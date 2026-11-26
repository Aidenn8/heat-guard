/* FLOW: the instrument diagram.
   Heat sources (busy processes) → valves → the efficiency and performance
   headers → the chip's ports → trunk → battery tank. The guard sits above as
   the controller: sensor lines come up from the tank and chip, control lines
   go down to the valves.
   Colour says what the guard thinks of each line (watched green, slowed cyan,
   paused red and still, everything it leaves alone a quiet olive); heat colour
   (green → amber → red with the battery) lives only on the trunk, tank and
   readouts. Everything that moves is driven by HG.anim (one loop, ≤ 30 fps). */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, sv = HG.s, num = HG.num;

  /* at most 8 sources; at least 6 when there are that many processes, so a
     quiet Mac still reads as a working system (idle ones in the quiet colour) */
  var MAX_SRC = 8, MIN_SRC = 6, REST_SLOT = 8, SLOTS = 9;
  var ENTER_W = 0.05, LEAVE_W = 0.03, HOLD_S = 3, FADE_MS = 320;

  var RGB = {
    green: [92, 240, 140], amber: [255, 181, 71], red: [255, 74, 104], cyan: [70, 212, 228],
    olive: [158, 174, 124], pRoute: [168, 212, 166], rest: [128, 140, 116], dim: [96, 110, 92]
  };
  function rgb(c, a) { return a == null ? "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")" : "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")"; }
  function mix(a, b, t) {
    t = HG.clamp(t, 0, 1);
    return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); });
  }
  function lift(c) { return mix(c, [255, 255, 255], 0.35); }
  function lim(snap, k, d) { var v = num(snap.limits[k]); return v === null ? d : v; }

  /* heat colour: green → amber → red as the battery climbs from calm through
     slow to pause (chip if there's no battery). Used for the trunk, the tank
     and the readouts only. */
  function heatScale(snap) {
    var b = num(snap.sensors.battery);
    if (b !== null) return { t: b, calm: lim(snap, "batteryCalm", 35), ease: lim(snap, "batteryEase", 37), pause: lim(snap, "batteryPause", 40) };
    var c = num(snap.sensors.chip);
    if (c === null) return null;
    var ease = lim(snap, "chipEase", 105);
    return { t: c, calm: lim(snap, "chipCalm", 95), ease: ease, pause: ease + 6 };
  }
  function heatRGB(snap) {
    var k = heatScale(snap);
    if (!k || k.t <= k.calm) return RGB.green;
    if (k.t <= k.ease) return mix(RGB.green, RGB.amber, (k.t - k.calm) / (k.ease - k.calm));
    if (k.t <= k.pause) return mix(RGB.amber, RGB.red, (k.t - k.ease) / (k.pause - k.ease));
    return RGB.red;
  }
  /* the band the heat colour is in: calm, warming toward slow, toward pause,
     past pause. The tank fades its colour only when this changes. */
  function heatTone(snap) {
    var k = heatScale(snap);
    if (!k) return "none";
    return k.t <= k.calm ? "calm" : k.t <= k.ease ? "warm" : k.t <= k.pause ? "hot" : "over";
  }
  /* colour of a source line: the guard's relation to that process */
  function lineRGB(st) {
    return st === "watched" ? RGB.green : st === "slowed" ? RGB.cyan : st === "paused" ? RGB.red : RGB.olive;
  }

  /* stroke width 1.5–7 px on a log scale of watts */
  function widthFor(w) {
    w = Math.max(0, w || 0);
    return 1.5 + 5.5 * Math.min(1, Math.log10(1 + w / 0.02) / Math.log10(1 + 10 / 0.02));
  }
  function isHeld(p) { return p.status === "paused" || p.status === "slowed"; }
  function isActuated(p) { return p.status === "watched" || isHeld(p); }
  function keyOf(p) { return p.pid + ":" + Math.round(p.started || 0); }
  function title(str) { str = String(str || ""); return str.charAt(0).toUpperCase() + str.slice(1); }

  /* a value that eases to a new target over `ms`, read from the clock (like a
     CSS transition), so it is right whenever it's drawn, even without frames */
  function Fader(v) { this.from = v; this.to = v; this.t0 = 0; this.ms = 1; }
  Fader.prototype.set = function (to, ms) {
    if (to === this.to) return;
    var now = performance.now();
    this.from = this.value(now); this.to = to; this.t0 = now; this.ms = ms;
  };
  Fader.prototype.value = function (now) {
    var k = (now - this.t0) / this.ms;
    return k >= 1 ? this.to : this.from + (this.to - this.from) * Math.max(0, k);
  };
  Fader.prototype.busy = function (now) { return now - this.t0 < this.ms; };
  Fader.prototype.snap = function () { this.from = this.to; this.t0 = 0; };
  function fadeRGB(from, to, ms) { return { c: [new Fader(from[0]), new Fader(from[1]), new Fader(from[2])], set: function (rgbTo) { for (var i = 0; i < 3; i++) this.c[i].set(rgbTo[i], ms); } }; }
  function rgbAt(f, now) { return "rgb(" + Math.round(f.c[0].value(now)) + "," + Math.round(f.c[1].value(now)) + "," + Math.round(f.c[2].value(now)) + ")"; }

  /* ---------- a pipe: a dark tube with thin edges (SVG, static), and inside
     it small glowing heads with fading tails moving toward the end of the path.
     The moving part is drawn on one canvas over the drawing (see drawComets):
     restyling ~20 dashed SVG paths 30 times a second cost far more than
     stroking them on a canvas. Same layers, dashes, widths and colours. ---------- */
  function Pipe(parent, cls, opts) {
    opts = opts || {};
    if (opts.tube !== false) {
      this.g = sv("g", { "class": "pipe is-off " + (cls || "") }, parent);
      this.edge = sv("path", { "class": "p-edge" }, this.g);
      this.body = sv("path", { "class": "p-body" }, this.g);
      this.tint = sv("path", { "class": "p-tint" }, this.g);
    }
    this.d = ""; this.p2 = null;
    this.w = 0; this.tw = 1.5; this.wTube = null;
    this.v = 0; this.off = 0;
    this.period = 28; this.widths = [0.9, 1.1, 4.5, 1.5]; this.op = 1;
    this.dashes = [[0, 11, 17, 0], [0, 19, 9, 0], [0, 23.5, 4.5, 0], [0, 25, 3, 0]];
    this.css = null; this.color = null;
    this.mode = "off"; this.fa = new Fader(0);   /* comets fade in and out over .35 s */
    this.gain = opts.gain || 1;
    this.clipX = null;
  }
  Pipe.prototype.path = function (d) {
    if (d === this.d) return;
    this.d = d;
    if (this.g) { this.edge.setAttribute("d", d); this.body.setAttribute("d", d); this.tint.setAttribute("d", d); }
    this.p2 = d ? new Path2D(d) : null;
  };
  Pipe.prototype.paint = function (c) {
    var key = c.join(",");
    if (key === this.color) return;
    this.color = key;
    if (this.edge) { this.edge.style.stroke = rgb(c, 0.34); this.tint.style.stroke = rgb(c, 0.08); }
    /* tail 2, tail 1, glow, head */
    this.css = [rgb(c, 0.32), rgb(c, 0.7), rgb(c, 0.32), rgb(lift(c))];
  };
  Pipe.prototype.applyWidth = function () {
    var w = this.w, P = Math.max(28, w * 6);
    var lh = Math.max(3, w * 1.1), l1 = lh + Math.max(6, w * 1.8), l2 = Math.min(P * 0.78, lh + Math.max(14, w * 3.6));
    this.period = P;
    /* dash patterns "0 gap len 0": one head (and its tails) per period */
    this.dashes = [[0, P - l2, l2, 0], [0, P - l1, l1, 0], [0, P - lh - 1.5, lh + 1.5, 0], [0, P - lh, lh, 0]];
    this.widths = [Math.max(0.9, w * 0.5), Math.max(1.1, w * 0.75), w + 3, w];
    /* small flows are fainter, so the big sources read first */
    this.op = this.gain * (0.72 + 0.28 * HG.clamp((w - 1.5) / 5.5, 0, 1));
    if (this.edge) {
      var tw = Math.round(w * 4) / 4;           /* the tube only follows visible steps */
      if (tw !== this.wTube) {
        this.wTube = tw;
        this.edge.setAttribute("stroke-width", (tw + 5).toFixed(2));
        this.body.setAttribute("stroke-width", (tw + 3).toFixed(2));
        this.tint.setAttribute("stroke-width", (tw + 3).toFixed(2));
      }
    }
  };
  Pipe.prototype.target = function (width, watts, instant) {
    this.tw = width;
    if (instant || !this.w) { this.w = width; this.applyWidth(); }
    /* speed ∝ log(1 + watts); at most 2.8 heads pass any point per second */
    this.v = Math.min(13 * Math.log(1 + Math.max(0, watts || 0)), this.period * 2.8);
  };
  /* "flow" (moving), "still" (stopped, visible) or "off" (empty tube) */
  Pipe.prototype.state = function (mode) {
    if (mode === this.mode) return;
    if (this.g) { this.g.classList.remove("is-" + this.mode); this.g.classList.add("is-" + mode); }
    this.mode = mode;
    this.fa.set(mode === "off" ? 0 : 1, 350);
  };
  /* returns true when something visible changed */
  Pipe.prototype.tick = function (dt, still, now) {
    var changed = false;
    if (Math.abs(this.tw - this.w) > 0.04) {
      this.w += (this.tw - this.w) * Math.min(1, dt * 5);
      this.applyWidth();
      changed = true;
    }
    if (this.fa.busy(now)) changed = true;
    if (!still && this.mode === "flow" && this.v > 0) {
      this.off -= this.v * dt;
      if (this.off < -this.period) this.off += this.period * Math.ceil(-this.off / this.period);
      changed = true;
    }
    return changed;
  };
  Pipe.prototype.draw = function (ctx, k, now) {
    var a = this.fa.value(now) * this.op * k;
    if (a < 0.01 || !this.p2 || !this.css) return;
    if (this.clipX != null) { ctx.save(); ctx.beginPath(); ctx.rect(0, 0, this.clipX, 1e5); ctx.clip(); }
    ctx.globalAlpha = a;
    ctx.lineDashOffset = this.off;
    for (var i = 0; i < 4; i++) {
      ctx.lineWidth = this.widths[i];
      ctx.strokeStyle = this.css[i];
      ctx.setLineDash(this.dashes[i]);
      ctx.stroke(this.p2);
    }
    if (this.clipX != null) ctx.restore();
  };
  /* a static tube (header bodies): edges and dark body, no particles */
  function Tube(parent, cls) {
    this.g = sv("g", { "class": "tube " + (cls || "") }, parent);
    this.edge = sv("path", { "class": "p-edge" }, this.g);
    this.body = sv("path", { "class": "p-body" }, this.g);
    this.tint = sv("path", { "class": "p-tint" }, this.g);
  }
  Tube.prototype.set = function (d, w, c) {
    [this.edge, this.body, this.tint].forEach(function (p) { p.setAttribute("d", d); });
    this.edge.setAttribute("stroke-width", (w + 5).toFixed(2));
    this.body.setAttribute("stroke-width", (w + 3).toFixed(2));
    this.tint.setAttribute("stroke-width", (w + 3).toFixed(2));
    this.edge.style.stroke = rgb(c, 0.3);
    this.tint.style.stroke = rgb(c, 0.07);
  };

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
    /* short enough for the node's second line even in a narrow window ("Heat + 3");
       the tooltip and the inspector name every process */
    g.groupLabel = !lead ? members.length + (members.length === 1 ? " process" : " processes") :
      !helpers ? lead.name : lead.name + " + " + helpers;
    g.cmd = members.map(function (p) { return p.name + " (pid " + p.pid + ")"; }).join(", ");
    g.why = "this window itself: " + (lead ? lead.name + " and " + helpers + (helpers === 1 ? " helper" : " helpers") :
      members.length + " processes") + " that run and draw this page. The guard never touches them";
    rest.push(g);
    return rest;
  }

  /* short line labels: what the guard thinks, in a few words */
  function lineNote(p, snap) {
    switch (p.status) {
      case "watched": return snap.guard.running ? "project work · guard can slow or pause it" : "project work · guard is off";
      case "slowed": return p.manual ? "slowed by you · on efficiency cores" : "slowed · moved to efficiency cores";
      case "paused": return p.manual ? "paused by you · frozen in place" : "paused · frozen in place";
      case "protected": return "protected · never touched";
      case "outside": return "not in a project folder · reported only";
      default: return "under " + lim(snap, "minCPUPercent", 25) + "% CPU · left alone";
    }
  }

  /* ---------- the view ---------- */
  var V = null;

  function mount(el) {
    V = {
      el: el, srcs: new Map(), leaving: [], challengers: {}, rankBad: 0,
      first: true, sel: null, snap: null, G: null, lastCountdown: -1, lastBar: 0,
      srcOrder: [], mainPipes: [], mainK: new Fader(1), cvDirty: true, dpr: 1
    };
    var root = h("section", { "class": "flow-view" });
    V.root = root;

    V.legend = h("div", { "class": "flow-legend" }, [
      legendItem("lg-watched", "watched"),
      legendItem("lg-slowed", "slowed · efficiency cores"),
      legendItem("lg-quiet", "left alone"),
      legendItem("lg-sig", "guard signal")
    ]);
    V.head = h("div", { "class": "sec-head" }, [
      h("span", { "class": "sec-title", text: "Heat flow" }),
      V.chips = h("span", { "class": "sec-chips" }),
      V.legend
    ]);

    V.stage = h("div", { "class": "flow-stage" });
    V.svg = sv("svg", { "class": "flow-svg", "aria-hidden": "true" });
    var defs = sv("defs", null, V.svg);
    var pat = sv("pattern", { id: "hg-scan", width: 4, height: 3, patternUnits: "userSpaceOnUse" }, defs);
    sv("rect", { x: 0, y: 0, width: 4, height: 1, "class": "scan-line" }, pat);
    V.tankClip = sv("clipPath", { id: "hg-tank-clip" }, defs);
    V.tankClipRect = sv("rect", null, V.tankClip);

    V.gSignals = sv("g", { "class": "l-signals" }, V.svg);
    V.gFixed = sv("g", { "class": "l-fixed" }, V.svg);
    V.gSources = sv("g", { "class": "l-sources" }, V.svg);
    V.gMain = sv("g", { "class": "l-main" }, V.svg);
    V.gTop = sv("g", { "class": "l-top" }, V.svg);

    V.bus = sv("path", { "class": "sig sig-bus" }, V.gSignals);
    V.sensTank = sv("path", { "class": "sig sig-in" }, V.gSignals);
    V.sensChip = sv("path", { "class": "sig sig-in" }, V.gSignals);
    V.busTerm = sv("rect", { "class": "sig-term", width: 6, height: 6 }, V.gTop);

    /* the manifold: efficiency and performance headers, each draining into its
       port on the chip (the E line hops over the P header) */
    V.hdr = {};
    ["e", "p"].forEach(function (k) {
      var hd = { k: k, segs: [] };
      hd.tube = new Tube(V.gFixed, "hdr-" + k);
      for (var i = 0; i < MAX_SRC; i++) hd.segs.push(new Pipe(V.gMain, "hdr hdr-" + k, { tube: false }));
      hd.exit = new Pipe(V.gMain, "exit exit-" + k);
      hd.port = sv("rect", { "class": "port port-" + k, width: 4, rx: 1 }, V.gTop);
      hd.tag = sv("g", { "class": "hdr-tag hdr-tag-" + k }, V.gTop);
      sv("rect", { x: -8, y: -8, width: 16, height: 16, rx: 2 }, hd.tag);
      sv("text", { x: 0, y: 3.5 }, hd.tag).textContent = k.toUpperCase();
      V.hdr[k] = hd;
    });

    V.trunkA = new Pipe(V.gMain, "trunk");
    V.trunkB = new Pipe(V.gMain, "trunk");
    V.restPipe = new Pipe(V.gMain, "rest", { gain: 0.45 });
    /* the canvas draws the moving comets in the same order the SVG layers had */
    ["e", "p"].forEach(function (k) { V.hdr[k].segs.forEach(function (sg) { V.mainPipes.push(sg); }); V.mainPipes.push(V.hdr[k].exit); });
    V.mainPipes.push(V.trunkA, V.trunkB, V.restPipe);
    V.junction = sv("circle", { "class": "junction", r: 4.5 }, V.gTop);
    V.trunkLabel = sv("text", { "class": "trunk-label" }, V.gTop);
    V.trunkSub = sv("text", { "class": "trunk-sub" }, V.gTop);

    V.tank = sv("g", { "class": "tank" }, V.gMain);
    V.tankShell = sv("rect", { "class": "tank-shell" }, V.tank);
    var inner = sv("g", { "clip-path": "url(#hg-tank-clip)" }, V.tank);
    V.tankBands = sv("g", { "class": "tank-bands" }, inner);
    V.tankFill = sv("rect", { "class": "tank-fill" }, inner);
    V.tankScan = sv("rect", { "class": "tank-scan", fill: "url(#hg-scan)" }, inner);
    V.tankWaveG = sv("g", null, inner);
    V.tankWave = sv("path", { "class": "tank-wave" }, V.tankWaveG);
    V.tankTicks = sv("g", { "class": "tank-ticks" }, V.tank);
    V.tankPtr = sv("path", { "class": "tank-ptr" }, V.tank);
    V.tankLevel = null; V.tankTarget = null; V.wavePhase = 0;
    V.waveFade = fadeRGB(RGB.green, RGB.green, 450);   /* the canvas wave follows the tank's colour fade */

    V.cv = h("canvas", { "class": "flow-cv", "aria-hidden": "true" });
    V.ctx = V.cv.getContext("2d");
    V.nodes = h("div", { "class": "flow-nodes" });
    V.chip = buildChip();
    V.tankLabel = h("div", { "class": "tank-label" }, [
      h("span", { "class": "lbl", text: "Battery" }),
      V.tankTemp = h("span", { "class": "tank-temp" })
    ]);
    V.tankNote = h("div", { "class": "tank-note", hidden: true, text: "No battery in this Mac, so the guard goes by the chip and macOS." });
    V.guard = buildGuard();
    V.empty = h("div", { "class": "flow-empty" }, [
      h("div", { "class": "fe-title", text: "Nothing busy right now" }),
      V.emptyText = h("div", { "class": "fe-text" })
    ]);
    V.insp = h("div", { "class": "insp", hidden: true });

    [V.svg, V.cv, V.nodes, V.chip.el, V.tankLabel, V.tankNote, V.guard.el, V.empty, V.insp].forEach(function (n) { V.stage.appendChild(n); });

    V.rest = { el: buildNode(true), sf: REST_SLOT };
    V.nodes.appendChild(V.rest.el.root);

    V.strip = h("div", { "class": "flow-strip" }, [buildSensors(), buildLog()]);

    root.appendChild(V.head);
    root.appendChild(V.stage);
    root.appendChild(V.strip);
    el.appendChild(root);

    V.offSnap = HG.on("snapshot", function (s) { render(s); });
    V.offSeries = HG.on("series", function () { if (V.snap) safe(renderSensors, V.snap); });
    V.offAnim = HG.anim.add(tick);
    /* losing focus stops the loop: settle into a still frame */
    V.offFocus = HG.on("focus", function () {
      if (!V || !V.snap) return;
      if (!HG.anim.running) safe(arrive);
      syncSignal();
      safe(drawComets);
    });
    V.onKey = function (e) {
      if (e.key === "Escape") { select(null); return; }
      var n = e.target && e.target.closest && e.target.closest("[data-node='proc']");
      if (n && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(n.getAttribute("data-key")); }
    };
    document.addEventListener("keydown", V.onKey);
    V.stage.addEventListener("click", function (e) {
      var n = e.target.closest("[data-node='proc']");
      if (n && !n.hasAttribute("data-leaving")) { select(n.getAttribute("data-key")); return; }
      if (!e.target.closest(".insp")) select(null);
    });
    V.chips.addEventListener("click", function (e) {
      var b = e.target.closest("[data-status]");
      if (!b) return;
      HG.emit("filter", b.getAttribute("data-status"));
      if (HG.tabs.get("processes")) HG.tabs.show("processes");
    });
    V.stage.addEventListener("mouseover", function (e) {
      var n = e.target.closest("[data-node='proc']");
      hover(n ? n.getAttribute("data-key") : null);
    });
    V.stage.addEventListener("mouseleave", function () { hover(null); });

    if (window.ResizeObserver) {
      V.ro = new ResizeObserver(function () { layout(); });
      V.ro.observe(V.stage);
    } else {
      V.onResize = function () { layout(); };
      window.addEventListener("resize", V.onResize);
    }
    layout();
    var s = HG.store.get();
    if (s) render(s);
  }

  function unmount() {
    if (!V) return;
    V.offSnap(); V.offSeries(); V.offAnim(); V.offFocus();
    document.removeEventListener("keydown", V.onKey);
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }

  function legendItem(cls, label) { return h("span", { "class": "lg " + cls }, [h("i"), label]); }

  /* ---------- builders ---------- */
  function buildNode(isRest) {
    var n = {};
    n.root = h("div", { "class": "src" + (isRest ? " src-rest is-in" : ""), "data-node": isRest ? "rest" : "proc" }, [
      h("div", { "class": "src-l1" }, [
        n.name = h("span", { "class": "src-name" }),
        n.watts = h("span", { "class": "src-w" })
      ]),
      h("div", { "class": "src-l2" }, [
        n.proj = h("span", { "class": "src-proj" }),
        n.cpu = h("span", { "class": "src-cpu" }),
        n.split = h("span", { "class": "src-split", title: "share of its CPU time on performance cores" }, [n.splitP = h("i")]),
        n.pill = h("span", { "class": "pill" })
      ])
    ]);
    if (!isRest) n.root.setAttribute("tabindex", "0");
    return n;
  }

  function buildChip() {
    var c = {};
    function cluster(cls, port, label) {
      var r = {};
      r.el = h("div", { "class": "c-cl " + cls }, [
        h("div", { "class": "c-cl-top" }, [
          h("span", { "class": "c-port", text: port }),
          h("span", { "class": "lbl", text: label }),
          r.w = h("span", { "class": "c-w" })
        ]),
        h("div", { "class": "c-cl-bot" }, [
          r.cores = h("span", { "class": "cores" }, [0, 1, 2, 3].map(function () { return h("i", null, h("b")); })),
          r.load = h("span", { "class": "c-load" })
        ])
      ]);
      return r;
    }
    c.p = cluster("c-p", "P", "Performance");
    c.e = cluster("c-e", "E", "Efficiency");
    c.el = h("div", { "class": "chip" }, [
      h("div", { "class": "c-head" }, [
        h("span", { "class": "sec-label", text: "Chip" }),
        c.temp = h("span", { "class": "c-temp" })
      ]),
      c.gauge = h("div", { "class": "c-gauge" }, [
        h("span", { "class": "c-gbar" }, [c.gfill = h("i"), c.gCalm = h("b", { "class": "mk mk-calm" }), c.gEase = h("b", { "class": "mk mk-ease" })]),
        c.gText = h("span", { "class": "c-gtext" })
      ]),
      c.p.el, c.e.el,
      h("div", { "class": "c-foot" }, [
        h("span", { "class": "lbl", text: "macOS" }),
        c.press = h("span", { "class": "c-press" }),
        c.pressBar = h("span", { "class": "press-bar" }, [0, 1, 2, 3, 4].map(function () { return h("i"); }))
      ])
    ]);
    return c;
  }

  function buildGuard() {
    var g = {};
    g.el = h("div", { "class": "guard", "data-level": "0" }, [
      h("div", { "class": "g-head" }, [
        h("span", { "class": "sec-label", text: "Guard" }),
        g.state = h("span", { "class": "g-state" }),
        g.every = h("span", { "class": "g-every" })
      ]),
      h("div", { "class": "g-body" }, [
        g.level = h("div", { "class": "g-level" }),
        h("div", { "class": "g-main" }, [
          g.reason = h("div", { "class": "g-reason" }),
          g.sub = h("div", { "class": "g-sub" })
        ])
      ]),
      h("div", { "class": "g-foot" }, [
        h("div", { "class": "g-cell g-next" }, [
          g.nextLbl = h("span", { "class": "lbl", text: "Next check" }),
          h("span", { "class": "g-bar" }, [g.bar = h("i")]),
          g.next = h("span", { "class": "val" })
        ]),
        h("div", { "class": "g-cell g-trend" }, [
          h("span", { "class": "lbl", text: "Trend" }),
          g.trend = h("span", { "class": "val" })
        ]),
        h("div", { "class": "g-cell g-snooze" }, [
          h("span", { "class": "lbl", text: "Snooze" }),
          g.snooze = h("span", { "class": "val" })
        ])
      ])
    ]);
    return g;
  }

  function buildSensors() {
    V.sens = {};
    var cells = [
      ["battery", "Battery"], ["chip", "Chip"], ["ssd", "SSD"], ["pressure", "macOS"], ["system", "Whole Mac"]
    ].map(function (d) {
      var c = { key: d[0] };
      c.el = h("div", { "class": "s-cell", "data-sensor": d[0] }, [
        h("div", { "class": "s-top" }, [
          h("span", { "class": "lbl", text: d[1] }),
          c.val = h("span", { "class": "s-val" })
        ]),
        c.svgWrap = h("div", { "class": "s-spark" }),
        c.sub = h("div", { "class": "s-sub" })
      ]);
      c.svg = sv("svg", { preserveAspectRatio: "none" });
      c.th = sv("line", { "class": "s-th" }, c.svg);
      c.area = sv("path", { "class": "s-area" }, c.svg);
      c.line = sv("path", { "class": "s-line" }, c.svg);
      c.dot = sv("circle", { "class": "s-dot", r: 2 }, c.svg);
      c.svgWrap.appendChild(c.svg);
      V.sens[d[0]] = c;
      return c.el;
    });
    return h("div", { "class": "panel p-sensors" }, [
      h("div", { "class": "panel-head" }, [
        h("span", { "class": "sec-label", text: "Sensors" }),
        V.sensStat = h("span", { "class": "micro" })
      ]),
      h("div", { "class": "s-cells" }, cells)
    ]);
  }

  function buildLog() {
    return h("div", { "class": "panel p-log" }, [
      h("div", { "class": "panel-head" }, [
        h("span", { "class": "sec-label", text: "Guard log" }),
        V.logStat = h("span", { "class": "micro" })
      ]),
      V.logList = h("ol", { "class": "glog" })
    ]);
  }

  /* ---------- geometry ---------- */
  function layout() {
    if (!V) return;
    var W = V.stage.clientWidth, H = V.stage.clientHeight;
    if (W < 50 || H < 50) return;
    var G = { W: W, H: H };
    G.srcW = HG.clamp(W * 0.19, 232, 290);
    G.slotH = H / SLOTS;
    G.nodeH = HG.clamp(G.slotH - 8, 34, 54);
    G.slotY = function (f) { return G.slotH * (f + 0.5); };
    G.busX = G.srcW + 13;
    G.valveX = G.srcW + 40;
    G.tickW = 104;
    G.tankW = HG.clamp(W * 0.105, 100, 156);
    G.trunkLen = HG.clamp(W * 0.07, 72, 104);
    G.chipW = HG.clamp(W * 0.23, 228, 330);
    G.clusterW = G.chipW + G.trunkLen + G.tankW + G.tickW;
    G.chipX = Math.round(W - G.clusterW);
    G.xP = Math.round(G.chipX - HG.clamp(W * 0.04, 40, 56));
    G.xE = Math.round(G.xP - HG.clamp(W * 0.045, 44, 62));
    G.guardX = G.chipX;
    G.guardW = W - G.chipX;
    G.guardH = HG.clamp(H * 0.2, 104, 122);
    G.restY = G.slotY(REST_SLOT);

    /* chip and tank fill the space under the guard */
    G.chipY = Math.round(G.guardH + 30);
    G.chipH = Math.round(HG.clamp(G.restY - 26 - G.chipY, 200, 380));
    var body = G.chipH - 30 - 30 - 30;            /* head, gauge, foot */
    G.pY = Math.round(G.chipY + 60 + body * 0.26);
    G.eY = Math.round(G.chipY + 60 + body * 0.74);
    G.clH = Math.round(HG.clamp(body / 2 - 10, 54, 92));
    G.portX = G.chipX;
    var head = 46;                                  /* battery label above the vessel */
    G.tankX = G.chipX + G.chipW + G.trunkLen;
    G.tankY = G.chipY + head + 4;
    G.tankH = G.chipY + G.chipH - G.tankY;
    G.trunkY = Math.round(G.tankY + G.tankH * 0.56);
    G.junctionX = Math.round(G.chipX + G.chipW + G.trunkLen * 0.42);
    V.G = G;
    /* the comet canvas covers only where pipes run: from the source nodes'
       edge to the battery vessel (fewer pixels to clear and hand over) */
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    G.cx0 = Math.floor(G.srcW - 4);
    G.cw = Math.ceil(G.tankX + G.tankW + 2) - G.cx0;
    V.dpr = dpr;
    if (V.cv.width !== Math.round(G.cw * dpr) || V.cv.height !== Math.round(H * dpr)) {
      V.cv.width = Math.round(G.cw * dpr); V.cv.height = Math.round(H * dpr);   /* (this clears it) */
      V.cv.style.width = G.cw + "px"; V.cv.style.height = H + "px";
    }
    V.cv.style.left = G.cx0 + "px";

    V.svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    V.svg.setAttribute("width", W);
    V.svg.setAttribute("height", H);
    V.cvDirty = true;

    place(V.chip.el, G.chipX, G.chipY, G.chipW, G.chipH);
    place(V.chip.p.el, 10, G.pY - G.chipY - G.clH / 2, G.chipW - 20, G.clH);
    place(V.chip.e.el, 10, G.eY - G.chipY - G.clH / 2, G.chipW - 20, G.clH);
    V.chip.el.style.setProperty("--tile", Math.round(HG.clamp((G.chipW - 20 - 150) / 4 - 5, 16, 30)) + "px");
    place(V.guard.el, G.guardX, 0, G.guardW, G.guardH);

    G.hdrTop = Math.min(G.slotY(0), G.pY) - 6;
    G.hdrBot = Math.max(G.slotY(MAX_SRC - 1), G.eY) + 6;
    ["e", "p"].forEach(function (k) {
      var hd = V.hdr[k], x = k === "p" ? G.xP : G.xE, py = k === "p" ? G.pY : G.eY;
      hd.x = x; hd.py = py;
      hd.d = "M" + x + " " + G.hdrTop + " V" + G.hdrBot;
      hd.tag.setAttribute("transform", "translate(" + x + "," + Math.max(9, G.hdrTop - 11) + ")");
      if (k === "p") hd.exit.path("M" + x + " " + py + " H" + G.portX);
      else hd.exit.path("M" + x + " " + py + " H" + (G.xP - 8) + " A8 8 0 0 1 " + (G.xP + 8) + " " + py + " H" + G.portX);
    });

    V.trunkA.path("M" + (G.chipX + G.chipW) + " " + G.trunkY + " H" + G.junctionX);
    V.trunkB.path("M" + G.junctionX + " " + G.trunkY + " H" + (G.tankX + 2));
    V.trunkB.clipX = G.tankX + 0.5;              /* the comets end at the vessel wall */
    var r = 14;
    V.restPipe.path("M" + G.srcW + " " + G.restY + " H" + (G.junctionX - r) +
      " Q" + G.junctionX + " " + G.restY + " " + G.junctionX + " " + (G.restY - r) + " V" + G.trunkY);
    V.junction.setAttribute("cx", G.junctionX);
    V.junction.setAttribute("cy", G.trunkY);
    var lx = (G.chipX + G.chipW + G.tankX) / 2;
    V.trunkLabel.setAttribute("x", lx); V.trunkLabel.setAttribute("y", G.trunkY - 15);
    V.trunkSub.setAttribute("x", lx); V.trunkSub.setAttribute("y", G.trunkY - 31);

    setRect(V.tankShell, G.tankX, G.tankY, G.tankW, G.tankH);
    var ry = Math.min(G.tankW * 0.28, 28);
    V.tankShell.setAttribute("rx", G.tankW / 2); V.tankShell.setAttribute("ry", ry);
    setRect(V.tankClipRect, G.tankX + 1, G.tankY + 1, G.tankW - 2, G.tankH - 2);
    V.tankClipRect.setAttribute("rx", G.tankW / 2 - 1); V.tankClipRect.setAttribute("ry", ry - 1);
    /* the same rounded shape, for clipping the wave on the canvas */
    (function () {
      var x = G.tankX + 1, y = G.tankY + 1, w = G.tankW - 2, hh = G.tankH - 2, rx = G.tankW / 2 - 1, r2 = ry - 1;
      V.tankClip2 = new Path2D("M" + (x + rx) + " " + y + " A" + rx + " " + r2 + " 0 0 1 " + (x + w) + " " + (y + r2) +
        " V" + (y + hh - r2) + " A" + rx + " " + r2 + " 0 0 1 " + (x + w - rx) + " " + (y + hh) +
        " A" + rx + " " + r2 + " 0 0 1 " + x + " " + (y + hh - r2) + " V" + (y + r2) + " A" + rx + " " + r2 + " 0 0 1 " + (x + rx) + " " + y + " Z");
    })();
    G.tankInnerTop = G.tankY + ry * 0.55;
    G.tankInnerBot = G.tankY + G.tankH - ry * 0.55;
    G.tankYFor = function (c) {
      return G.tankInnerBot - HG.clamp((c - 25) / 20, 0, 1) * (G.tankInnerBot - G.tankInnerTop);
    };
    place(V.tankLabel, G.tankX - 24, G.chipY, G.tankW + 48, head);
    place(V.tankNote, G.tankX + 8, G.tankY + G.tankH * 0.3, G.tankW - 16, G.tankH * 0.4);

    var gy = G.guardH;
    V.sensTank.setAttribute("d", "M" + (G.tankX + G.tankW / 2) + " " + (G.chipY - 1) + " V" + gy);
    V.sensChip.setAttribute("d", "M" + (G.chipX + G.chipW * 0.5) + " " + (G.chipY - 1) + " V" + gy);

    place(V.empty, 0, G.slotY(0) - G.nodeH / 2, Math.min(G.srcW + 200, G.xE - 30), null);

    V.rest.el.root.style.width = G.srcW + "px";
    V.rest.el.root.style.height = G.nodeH + "px";
    V.rest.el.root.style.transform = "translate(0," + (G.restY - G.nodeH / 2) + "px)";

    V.srcs.forEach(function (src) { positionSrc(src, true); });
    V.leaving.forEach(function (src) { positionSrc(src, true); });
    /* sizes the per-second path needs, read here (on resize) and nowhere else */
    for (var sk in V.sens) { V.sens[sk].W = V.sens[sk].svgWrap.clientWidth; V.sens[sk].H = V.sens[sk].svgWrap.clientHeight; }
    V.logH = V.logList.clientHeight;
    V.logKey = null;
    if (V.snap) { drawTankStatic(V.snap); renderBus(V.snap); renderHeaders(); renderChipGauge(V.snap); placeInspector(); safe(renderSensors, V.snap); safe(drawComets); }
  }
  function place(el, x, y, w, hgt) {
    el.style.left = x + "px"; el.style.top = y + "px";
    if (w != null) el.style.width = w + "px";
    if (hgt != null) el.style.height = hgt + "px";
  }
  function setRect(r, x, y, w, hgt) {
    r.setAttribute("x", x); r.setAttribute("y", y); r.setAttribute("width", Math.max(0, w)); r.setAttribute("height", Math.max(0, hgt));
  }

  /* ---------- sources ---------- */
  function makeSrc(p, slot) {
    var src = { key: keyOf(p), proc: p, slot: slot, sf: slot, node: buildNode(false), ew: 0, pw: 0,
      fade: new Fader(0), hk: new Fader(1), teeE: fadeRGB(RGB.dim, RGB.dim, 400), teeP: fadeRGB(RGB.dim, RGB.dim, 400) };
    src.fade.set(1, 320);                     /* fade in (0.32 s) */
    src.node.root.setAttribute("data-key", src.key);
    src.g = sv("g", { "class": "src-g" }, V.gSources);
    src.tap = sv("path", { "class": "sig sig-tap" }, src.g);
    src.up = new Pipe(src.g, "up");
    src.down = new Pipe(src.g, "down");
    src.toP = new Pipe(src.g, "to-p");
    src.note = sv("text", { "class": "line-note" }, src.g);
    src.dotE = sv("circle", { "class": "tee tee-e", r: 3 }, src.g);
    src.dotP = sv("circle", { "class": "tee tee-p", r: 3 }, src.g);
    src.valve = sv("g", { "class": "valve", "data-valve": "open" }, src.g);
    sv("rect", { "class": "v-back", x: -10, y: -7, width: 20, height: 14 }, src.valve);
    src.act = sv("g", { "class": "v-act" }, src.valve);
    sv("line", { x1: 0, y1: -1, x2: 0, y2: -10 }, src.act);
    sv("path", { d: "M-5.5 -10 A5.5 5.5 0 0 1 5.5 -10 Z" }, src.act);
    sv("path", { "class": "v-l", d: "M-8.5 -6 L0 0 L-8.5 6 Z" }, src.valve);
    sv("path", { "class": "v-r", d: "M8.5 -6 L0 0 L8.5 6 Z" }, src.valve);
    V.nodes.appendChild(src.node.root);
    V.srcs.set(src.key, src);
    V.srcOrder.push(src);
    V.cvDirty = true;
    positionSrc(src, true);
    void src.node.root.offsetWidth;  /* fade in (≥ 250 ms, ≤ 400 ms) */
    src.node.root.classList.add("is-in");
    src.g.classList.add("is-in");
    return src;
  }

  function leaveSrc(src) {
    V.srcs.delete(src.key);
    src.leaving = true;
    src.fade.set(0, 320);
    src.node.root.setAttribute("data-leaving", "");
    src.g.setAttribute("data-leaving", "");
    src.node.root.classList.remove("is-in");
    src.g.classList.remove("is-in");
    V.leaving.push(src);
    setTimeout(function () {
      src.node.root.remove();
      src.g.remove();
      if (V) {
        V.leaving = V.leaving.filter(function (x) { return x !== src; });
        V.srcOrder = V.srcOrder.filter(function (x) { return x !== src; });
        V.cvDirty = true;
      }
    }, FADE_MS + 40);
  }

  function positionSrc(src, force) {
    var G = V.G;
    if (!G) return;
    var y = G.slotY(src.sf);
    if (!force && src.y === y) return;
    src.y = y;
    var root = src.node.root, yy = y.toFixed(1);
    root.style.width = G.srcW + "px";
    root.style.height = G.nodeH + "px";
    root.style.transform = "translate(0," + (y - G.nodeH / 2).toFixed(1) + "px)";
    src.up.path("M" + G.srcW + " " + yy + " H" + (G.valveX - 9));
    src.down.path("M" + (G.valveX + 9) + " " + yy + " H" + G.xE);
    src.toP.path("M" + G.xE + " " + yy + " H" + G.xP);
    src.dotE.setAttribute("cx", G.xE); src.dotE.setAttribute("cy", yy);
    src.dotP.setAttribute("cx", G.xP); src.dotP.setAttribute("cy", yy);
    src.valve.setAttribute("transform", "translate(" + G.valveX + "," + yy + ")");
    src.tap.setAttribute("d", "M" + G.busX + " " + (y - 15).toFixed(1) + " H" + (G.valveX - 5.5));
    src.note.setAttribute("x", G.valveX + 18);
    src.note.setAttribute("y", (y - 9).toFixed(1));
    src.noteMax = Math.max(0, Math.floor((G.xE - G.valveX - 34) / 6));
    if (src.noteText != null) setNote(src, src.noteText, true);
  }
  function setNote(src, text, force) {
    var max = src.noteMax || 0, t = text;
    if (t.length > max) t = text.split(" · ")[0];               /* the short form: "slowed", "paused by you" … */
    if (t.length > max) t = max > 3 ? t.slice(0, max - 1) + "…" : "";
    if (force || t !== src.noteShown) { src.note.textContent = t; src.noteShown = t; }
    src.noteText = text;
  }

  /* header segments: from each tap toward the port, carrying the running sum */
  function renderHeaders() {
    if (!V || !V.G) return;
    ["e", "p"].forEach(function (k) {
      var hd = V.hdr[k], taps = [];
      V.srcs.forEach(function (s) {
        var w = k === "p" ? s.pw : s.ew;
        if (w > 0.004) taps.push({ y: s.y, w: w });
      });
      var above = taps.filter(function (t) { return t.y < hd.py; }).sort(function (a, b) { return a.y - b.y; });
      var below = taps.filter(function (t) { return t.y >= hd.py; }).sort(function (a, b) { return b.y - a.y; });
      var segs = [], total = 0;
      [above, below].forEach(function (side) {
        var acc = 0;
        side.forEach(function (t, i) {
          acc += t.w;
          var y1 = i + 1 < side.length ? side[i + 1].y : hd.py;
          if (Math.abs(y1 - t.y) > 0.5) segs.push({ y0: t.y, y1: y1, w: acc });
        });
        total += acc;
      });
      var c = k === "p" ? RGB.pRoute : RGB.cyan;
      hd.segs.forEach(function (pipe, i) {
        var sg = segs[i];
        pipe.paint(c);
        if (!sg) { pipe.state("off"); pipe.path(""); return; }
        pipe.path("M" + hd.x + " " + sg.y0.toFixed(1) + " V" + sg.y1.toFixed(1));
        pipe.target(widthFor(sg.w), sg.w);
        pipe.state("flow");
      });
      hd.tube.set(hd.d, widthFor(Math.max(total, 0.02)), c);
      hd.exit.paint(c);
      hd.exit.target(widthFor(total), total);
      hd.exit.state(total > 0.004 ? "flow" : "off");
      var bw = widthFor(total) + 10;
      hd.port.setAttribute("x", V.G.portX - 2); hd.port.setAttribute("y", (hd.py - bw / 2).toFixed(1));
      hd.port.setAttribute("height", bw.toFixed(1));
      hd.port.style.fill = rgb(c);
      hd.portBox = [V.G.portX - 2, hd.py - bw / 2, bw, rgb(c)];
      hd.total = total;
      V.cvDirty = true;
    });
  }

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

  /* ---------- per-snapshot rendering ---------- */
  function render(snap) {
    if (!V) return;
    if (!V.snap) {
      V.instant = true;
      V.root.classList.add("is-instant");
      setTimeout(function () { if (V) V.root.classList.remove("is-instant"); }, 80);
    }
    V.snap = snap;
    if (!V.G) layout();
    if (!V.G) return;
    V.procs = safe(groupSelf, snap) || snap.processes;
    safe(reconcile, snap);

    var heat = heatRGB(snap);
    V.heat = heat;
    var running = !!snap.guard.running;
    var shownW = 0, pW = 0, eW = 0, pLoad = 0, eLoad = 0, shown = 0;
    V.srcs.forEach(function (src) {
      var p = src.proc;
      shown += p.members ? p.members.length : 1;
      shownW += p.watts;
      var share = p.status === "slowed" ? 0 : HG.clamp(p.pcore / 100, 0, 1);
      if (p.status !== "paused") {
        pW += p.watts * share; eW += p.watts * (1 - share);
        pLoad += p.cpu / 100 * share; eLoad += p.cpu / 100 * (1 - share);
      }
      safe(renderSrc, src, snap, running);
    });

    /* rest of Mac: system minus what's shown (so the picture adds up) */
    var others = snap.processes.length - shown;
    var minCPU = lim(snap, "minCPUPercent", 25);
    var busyOthers = 0, heldOthers = 0;
    V.procs.forEach(function (p) {
      if (V.srcs.has(keyOf(p))) return;
      if (isHeld(p)) heldOthers++;
      else if (p.cpu >= minCPU) busyOthers++;
    });
    var system = num(snap.power.system), restW = 0;
    if (system !== null) restW = Math.max(0, system - shownW);
    else V.procs.forEach(function (p) { if (!V.srcs.has(keyOf(p))) restW += p.watts; });
    var rn = V.rest.el;
    HG.text(rn.name, "rest of Mac");
    HG.text(rn.watts, fmt.watts(restW));
    HG.text(rn.proj, (heldOthers ? heldOthers + " more held · " : "") + (busyOthers ? busyOthers + " more busy · " : "") +
      others + " other processes" + (system !== null ? " · screen, radios" : ""));
    HG.text(rn.pill, heldOthers ? "+" + heldOthers + " held" : busyOthers ? "+" + busyOthers + " busy" : "not guarded");
    rn.pill.className = "pill " + (heldOthers ? "tone-red" : busyOthers ? "tone-amber" : "tone-dim");
    rn.root.title = (heldOthers ? heldOthers + " more slowed or paused processes don't fit here; see PROCESSES for all of them.\n" : "") +
      "Everything not shown above: " + others + " other processes of yours" +
      (system !== null ? ", plus the screen, radios and macOS itself (whole Mac " + fmt.watts(system) + " minus the sources above)" : "") +
      ". The guard has no valve here; it only acts on project work.";
    V.restPipe.paint(RGB.rest);
    V.restPipe.target(widthFor(restW), restW);
    V.restPipe.state(restW > 0.005 ? "flow" : "off");

    /* trunk: heat colour; chip → junction carries the sources, junction → tank the whole Mac */
    var total = system !== null ? system : shownW + restW;
    V.trunkA.paint(heat); V.trunkA.target(widthFor(shownW), shownW); V.trunkA.state(shownW > 0.005 ? "flow" : "off");
    V.trunkB.paint(heat); V.trunkB.target(7, total); V.trunkB.state(total > 0.005 ? "flow" : "off");
    V.junction.style.fill = rgb(heat);
    V.junctionFill = rgb(heat);
    HG.text(V.trunkLabel, fmt.watts(total));
    HG.text(V.trunkSub, system !== null ? "whole Mac" : "processes");
    safe(renderHeaders);

    safe(renderChip, snap, pW, eW, pLoad, eLoad);
    safe(renderTank, snap);
    safe(renderGuard, snap);
    safe(renderBus, snap);
    safe(renderHead, snap);
    safe(renderSensors, snap);
    safe(renderLog, snap);

    var none = V.srcs.size === 0;
    V.empty.hidden = !none;
    if (none) {
      var roots = snap.limits.roots.length ? snap.limits.roots.join(" and ") : "your project folders";
      HG.text(V.emptyText, "The guard watches project work in " + roots + " that uses more than " +
        minCPU + "% of a core. Everything else is in rest of Mac below.");
    }
    if (V.sel) safe(renderInspector);
    if (V.instant) { V.instant = false; settle(); }
    if (!HG.anim.running) safe(arrive);
    safe(drawComets);     /* right away too, so the picture is complete without a frame */
  }
  /* no frames are running (window in the background, or no rAF): skip the
     easing and put sources, widths and the tank where they're going */
  function arrive() {
    var moved = false;
    V.srcs.forEach(function (src) {
      if (src.sf !== src.slot) { src.sf = src.slot; positionSrc(src); moved = true; }
      [src.up, src.down, src.toP].forEach(function (p) { if (p.w !== p.tw) { p.w = p.tw; p.applyWidth(); } });
    });
    V.mainPipes.forEach(function (p) { if (p.w !== p.tw) { p.w = p.tw; p.applyWidth(); } });
    if (moved) renderHeaders();
    if (V.tankTarget != null && V.tankLevel !== V.tankTarget) { V.tankLevel = V.tankTarget; drawTankLevel(); }
  }
  /* the first picture appears at once, with no fades */
  function settle() {
    V.srcs.forEach(function (src) {
      src.fade.snap(); src.teeE.c.forEach(function (f) { f.snap(); }); src.teeP.c.forEach(function (f) { f.snap(); });
      [src.up, src.down, src.toP].forEach(function (p) { p.fa.snap(); });
    });
    V.mainPipes.forEach(function (p) { p.fa.snap(); });
  }

  function renderSrc(src, snap, running) {
    var p = src.proc, n = src.node, st = p.status;
    var info = HG.STATUS[st] || HG.STATUS.idle;
    var paused = st === "paused", slowed = st === "slowed";
    n.root.setAttribute("data-status", st);
    n.root.setAttribute("data-pid", p.pid);
    src.g.setAttribute("data-status", st);
    HG.text(n.name, p.name);
    HG.text(n.watts, paused ? "frozen" : fmt.watts(p.watts));
    var where = p.groupLabel || p.project || (p.folder && p.folder !== "/" ? p.folder : "");
    HG.text(n.proj, where || "app");
    HG.text(n.cpu, paused ? "" : fmt.pct(p.cpu) + " cpu");
    n.cpu.hidden = paused; n.split.hidden = paused;
    n.splitP.style.transform = "scaleX(" + (slowed ? 0 : HG.clamp(p.pcore, 0, 100) / 100).toFixed(3) + ")";
    HG.text(n.pill, p.manual ? "you " + info.label : info.label);
    n.pill.className = "pill tone-" + info.tone;
    n.root.title = p.name + " (pid " + p.pid + ")\n" + p.cmd + "\n\n" + title(p.why || info.say);
    setNote(src, lineNote(p, snap));

    var w = p.watts;
    var pShare = slowed ? 0 : HG.clamp(p.pcore / 100, 0, 1);
    var pw = w * pShare, ew = w * (1 - pShare);
    var c = lineRGB(st);
    src.up.paint(c); src.down.paint(c);
    src.toP.paint(st === "watched" ? RGB.green : RGB.olive);
    if (paused) {
      src.up.target(Math.max(src.up.w, widthFor(0.3)), 0);
      src.up.state("off"); src.down.state("off"); src.toP.state("off");
      src.down.target(1.5, 0); src.toP.target(1.5, 0);
      src.ew = 0; src.pw = 0;
    } else {
      src.up.target(widthFor(w), w); src.up.state("flow");
      src.down.target(widthFor(w), w); src.down.state("flow");
      src.toP.target(widthFor(pw), pw); src.toP.state(pw > 0.004 ? "flow" : "off");
      src.ew = ew; src.pw = pw;
    }
    src.teeE.set(!paused && ew > 0.004 ? RGB.cyan : RGB.dim);
    src.teeP.set(!paused && pw > 0.004 ? RGB.pRoute : RGB.dim);
    HG.attr(src.valve, "data-valve", paused ? "closed" : slowed ? "half" : "open");
    HG.attr(src.valve, "data-actuated", running && isActuated(p) ? "yes" : "no");
    HG.attr(src.valve, "data-manual", p.manual ? "yes" : "no");
    HG.attr(src.tap, "data-on", running && isActuated(p) ? (isHeld(p) ? "held" : "yes") : "no");
  }

  function renderChipGauge(snap) {
    var c = V.chip, chip = num(snap.sensors.chip);
    var lo = 30, hi = 110, calm = lim(snap, "chipCalm", 95), ease = lim(snap, "chipEase", 105);
    function at(v) { return HG.clamp((v - lo) / (hi - lo), 0, 1) * 100; }
    c.gCalm.style.left = at(calm) + "%";
    c.gEase.style.left = at(ease) + "%";
    c.gfill.style.transform = "scaleX(" + (chip === null ? 0 : at(chip) / 100).toFixed(4) + ")";
    c.gfill.style.background = rgb(chip === null ? RGB.dim : chip >= ease ? RGB.red : chip >= calm ? RGB.amber : V.heat || RGB.green);
    HG.text(c.gText, "normal up to ~" + ease + " °C");
  }
  function renderChip(snap, pW, eW, pLoad, eLoad) {
    var c = V.chip, chip = num(snap.sensors.chip);
    HG.text(c.temp, fmt.temp(chip));
    c.temp.className = "c-temp " + toneFor(chip, lim(snap, "chipCalm", 95), lim(snap, "chipEase", 105));
    renderChipGauge(snap);
    fillCores(c.p, pLoad, pW);
    fillCores(c.e, eLoad, eW);
    var pr = num(snap.sensors.pressure);
    HG.text(c.press, snap.sensors.pressureName || (pr === null ? "unknown" : "level " + pr));
    var bars = c.pressBar.children, pp = lim(snap, "pressurePause", 3);
    for (var i = 0; i < bars.length; i++) {
      bars[i].className = pr !== null && i <= pr ? (i >= pp ? "on hot" : i >= 2 ? "on warm" : "on") : "";
    }
  }
  function fillCores(row, load, watts) {
    var cells = row.cores.children;
    for (var i = 0; i < cells.length; i++) cells[i].firstChild.style.transform = "scaleY(" + (Math.round(HG.clamp(load - i, 0, 1) * 100) / 100) + ")";
    HG.text(row.load, load.toFixed(1) + " of 4 busy");
    HG.text(row.w, fmt.watts(watts));
    row.el.title = "About " + load.toFixed(1) + " of the 4 cores busy with the sources shown, making " + fmt.watts(watts);
  }
  function toneFor(v, warm, hot) {
    if (v === null) return "tone-dim";
    return v >= hot ? "tone-red" : v >= warm ? "tone-amber" : "tone-ok";
  }

  function drawTankStatic(snap) {
    var G = V.G, ticks = V.tankTicks, bands = V.tankBands;
    while (ticks.firstChild) ticks.removeChild(ticks.firstChild);
    while (bands.firstChild) bands.removeChild(bands.firstChild);
    var hasBat = num(snap.sensors.battery) !== null;
    V.tank.setAttribute("data-battery", hasBat ? "yes" : "no");
    V.tankStaticKey = [lim(snap, "batteryCalm", 35), lim(snap, "batteryEase", 37), lim(snap, "batteryPause", 40), G.W, G.H, hasBat].join();
    if (!hasBat) return;
    var calm = lim(snap, "batteryCalm", 35), ease = lim(snap, "batteryEase", 37), pause = lim(snap, "batteryPause", 40);
    var xr = G.tankX + G.tankW;
    function band(from, to, cls) {
      var y0 = G.tankYFor(to), y1 = G.tankYFor(from);
      sv("rect", { x: G.tankX, y: y0, width: G.tankW, height: Math.max(0, y1 - y0), "class": cls }, bands);
    }
    band(ease, pause, "zone-ease");
    band(pause, 45, "zone-pause");
    [[pause, "pause", "t-red"], [ease, "slow", "t-amber"], [calm, "calm", "t-green"]].forEach(function (t) {
      var y = G.tankYFor(t[0]);
      sv("line", { x1: G.tankX + 4, x2: xr - 4, y1: y, y2: y, "class": "tk-in " + t[2] }, bands);
      sv("line", { x1: xr + 3, x2: xr + 12, y1: y, y2: y, "class": "tk " + t[2] }, ticks);
      sv("text", { x: xr + 16, y: y + 3.5, "class": "tk-t " + t[2] }, ticks).textContent = t[0] + " °C " + t[1];
    });
    [25, 30, 45].forEach(function (c) {
      var y = G.tankYFor(c);
      sv("line", { x1: xr + 3, x2: xr + 7, y1: y, y2: y, "class": "tk tk-minor" }, ticks);
      sv("text", { x: xr + 16, y: y + 3.5, "class": "tk-t tk-minor" }, ticks).textContent = c + "";
    });
  }

  function renderTank(snap) {
    var G = V.G, b = num(snap.sensors.battery);
    var key = [lim(snap, "batteryCalm", 35), lim(snap, "batteryEase", 37), lim(snap, "batteryPause", 40), G.W, G.H, b !== null].join();
    if (key !== V.tankStaticKey) drawTankStatic(snap);
    if (b === null) {
      HG.text(V.tankTemp, "none");
      V.tankLabel.className = "tank-label is-none";
      V.tankNote.hidden = false;
      V.tankTarget = null;
      V.tankFill.setAttribute("height", 0);
      V.tankScan.setAttribute("height", 0);
      V.tankWave.setAttribute("d", "");
      V.waveP2 = null;
      V.tankPtr.setAttribute("d", "");
      return;
    }
    V.tankNote.hidden = true;
    V.tankLabel.className = "tank-label " + toneFor(b, lim(snap, "batteryEase", 37), lim(snap, "batteryPause", 40));
    HG.text(V.tankTemp, fmt.temp(b));
    var pw = snap.power, sub = [];
    if (num(pw.charge) !== null) sub.push(Math.round(pw.charge) + "%");
    sub.push(pw.onAC ? (pw.charging ? "charging" : "plugged in") : "on battery");
    V.tankLabel.title = "Battery " + fmt.temp(b) + " · " + sub.join(" · ");
    V.tankTarget = G.tankYFor(b);
    if (V.tankLevel == null) V.tankLevel = V.tankTarget;
    /* the colour fades (0.45 s) when the heat tone changes, and snaps for the
       small steps within a tone, so the readings don't start a fade each time */
    var c = heatRGB(snap), tone = heatTone(snap);
    if (V.tankTone != null && tone !== V.tankTone) {
      V.tank.classList.add("is-tone-fade");
      clearTimeout(V.toneTimer);
      V.toneTimer = setTimeout(function () { if (V) V.tank.classList.remove("is-tone-fade"); }, 520);
      V.waveFade.set(c);
      if (!HG.anim.running) V.waveFade.c.forEach(function (f) { f.snap(); });
    } else {
      V.waveFade.set(c);
      V.waveFade.c.forEach(function (f) { f.snap(); });
    }
    V.tankTone = tone;
    V.tankFill.style.fill = rgb(c, 0.17);
    V.tankPtr.style.fill = rgb(c);
    V.waveColor = true;
    /* ease toward the new level only for visible jumps, and only while frames run */
    if (!HG.anim.running || Math.abs(V.tankTarget - V.tankLevel) < 2) V.tankLevel = V.tankTarget;
    drawTankLevel();
  }
  function drawTankLevel() {
    var G = V.G, y = V.tankLevel;
    if (y == null) return;
    setRect(V.tankFill, G.tankX, y, G.tankW, G.tankY + G.tankH - y);
    setRect(V.tankScan, G.tankX, y + 2, G.tankW, Math.max(0, G.tankY + G.tankH - y - 2));
    var wl = G.tankW / 1.4, amp = 1.6, d = "", x0 = G.tankX - wl;
    for (var x = 0; x <= G.tankW + wl * 2; x += 4) {
      d += (x ? " L" : "M") + (x0 + x).toFixed(1) + " " + (y + Math.sin((x / wl) * Math.PI * 2) * amp).toFixed(2);
    }
    V.tankWave.setAttribute("d", d);
    V.waveP2 = new Path2D(d);
    V.tankWaveWl = wl;
    var xr = G.tankX + G.tankW;
    V.tankPtr.setAttribute("d", "M" + (xr + 1) + " " + y.toFixed(1) + " l6 -4 v8 z");
  }

  function renderGuard(snap) {
    var g = V.guard, gd = snap.guard, running = !!gd.running;
    var level = running ? (num(gd.level) || 0) : -1;
    HG.attr(g.el, "data-level", String(level));
    if (!running) {
      HG.text(g.state, "off");
      g.state.className = "g-state is-off";
      HG.text(g.every, "");
      HG.text(g.level, "OFF");
      HG.text(g.reason, "The guard isn't running");
      g.reason.title = "The guard isn't running";
      if (g.sub.__t !== "off") {
        g.sub.innerHTML = "";
        g.sub.__t = "off";
        g.sub.appendChild(document.createTextNode("Nothing will be slowed or paused. Run "));
        g.sub.appendChild(h("code", { text: "heat install" }));
      }
      g.sub.title = "Nothing will be slowed or paused. Run heat install to start the guard.";
      g.sub.className = "g-sub";
      HG.text(g.trend, trendText(snap));
      HG.text(g.snooze, "—");
      g.snooze.className = "val";
      updateCountdown();
      return;
    }
    HG.text(g.state, "on · pid " + (gd.pid != null ? gd.pid : "?"));
    g.state.className = "g-state is-on";
    HG.text(g.every, "checks every " + (num(gd.interval) || 20) + " s");
    HG.text(g.level, gd.levelName || HG.LEVELS[level] || "OK");
    HG.text(g.reason, title(gd.reason || "all clear"));
    g.reason.title = title(gd.reason || "all clear");
    var paused = 0, slowed = 0;
    snap.processes.forEach(function (p) { if (p.status === "paused") paused++; else if (p.status === "slowed") slowed++; });
    var sub;
    if (gd.warnings.length) { sub = gd.warnings[0]; g.sub.className = "g-sub is-warn"; }
    else {
      g.sub.className = "g-sub";
      sub = (paused || slowed)
        ? [paused ? paused + " paused" : "", slowed ? slowed + " slowed" : ""].filter(Boolean).join(", ")
        : "nothing slowed or paused";
      if (num(gd.levelSince) !== null) sub += " · " + (level ? "since " : "for ") + fmt.duration(HG.store.now() - gd.levelSince);
    }
    HG.text(g.sub, sub);
    g.sub.title = sub;
    HG.text(g.trend, trendText(snap));
    var snoozed = num(gd.snoozedUntil);
    if (snoozed !== null && snoozed > HG.store.now()) {
      HG.text(g.snooze, fmt.duration(snoozed - HG.store.now()) + " left");
      g.snooze.className = "val tone-orange";
    } else {
      HG.text(g.snooze, "off");
      g.snooze.className = "val";
    }
    V.lastCountdown = -1;
    updateCountdown();
  }
  function trendText(snap) {
    var tr = num(snap.sensors.trend), eta = num(snap.sensors.etaMinutes);
    if (tr === null) return num(snap.sensors.battery) === null ? "no battery" : "—";
    var word = tr >= 0.3 ? "warming" : tr <= -0.3 ? "cooling" : "steady";
    var s = (tr >= 0 ? "+" : "−") + Math.abs(tr).toFixed(1) + " °C/10 min";
    if (eta !== null) return s + " · " + lim(snap, "batteryEase", 37) + " °C in ~" + Math.round(eta) + " min";
    return s + ", " + word;
  }
  function updateCountdown() {
    var snap = V.snap;
    if (!snap) return;
    var gd = snap.guard, g = V.guard;
    if (!gd.running) {
      HG.text(g.nextLbl, "Last seen");
      HG.text(g.next, num(gd.lastCheck) !== null ? fmt.ago(gd.lastCheck) : "never");
      g.bar.style.transform = "scaleX(0)";
      return;
    }
    HG.text(g.nextLbl, "Next check");
    var now = HG.store.now(), next = num(gd.nextCheck), iv = num(gd.interval) || 20;
    if (next === null) { HG.text(g.next, "—"); return; }
    var left = next - now;
    var secs = Math.max(0, Math.ceil(left));
    if (secs !== V.lastCountdown) {
      V.lastCountdown = secs;
      HG.text(g.next, left <= 0 ? "now" : secs + " s");
    }
    var pct = Math.round(HG.clamp(1 - left / iv, 0, 1) * 200) / 2;
    if (pct !== V.lastBar) { V.lastBar = pct; g.bar.style.transform = "scaleX(" + (pct / 100) + ")"; }
  }

  function renderBus(snap) {
    var G = V.G, running = !!snap.guard.running;
    var maxY = -1, minY = Infinity, acting = false;
    V.srcs.forEach(function (s) {
      if (running && isActuated(s.proc)) {
        var y = G.slotY(s.slot) - 15;
        maxY = Math.max(maxY, y); minY = Math.min(minY, y);
        if (isHeld(s.proc)) acting = true;
      }
    });
    acting = acting || (running && (num(snap.guard.level) || 0) > 0);
    var gy = Math.round(G.guardH * 0.5);
    if (!running || maxY < 0) { V.bus.setAttribute("d", ""); V.busTerm.setAttribute("x", -20); }
    else {
      V.bus.setAttribute("d", "M" + G.guardX + " " + gy + " H" + G.busX +
        " M" + G.busX + " " + Math.min(minY, gy).toFixed(1) + " V" + Math.max(maxY, gy).toFixed(1));
      V.busMinY = Math.min(minY, gy); V.busMaxY = Math.max(maxY, gy);
      V.busTerm.setAttribute("x", G.guardX - 3); V.busTerm.setAttribute("y", gy - 3);
    }
    V.svg.setAttribute("data-acting", acting ? "yes" : "no");
    V.acting = acting;
    syncSignal();
    V.svg.setAttribute("data-guard", running ? "on" : "off");
    HG.attr(V.stage, "data-level", running ? String(num(snap.guard.level) || 0) : "-1");
  }

  function renderHead(snap) {
    var counts = {};
    snap.processes.forEach(function (p) { counts[p.status] = (counts[p.status] || 0) + 1; });
    var key = JSON.stringify(counts);
    if (key === V.chipKey) return;
    V.chipKey = key;
    V.chips.innerHTML = "";
    ["paused", "slowed", "watched", "protected", "outside", "idle"].forEach(function (st) {
      var n = counts[st] || 0, info = HG.STATUS[st];
      V.chips.appendChild(h("button", {
        "class": "fchip tone-" + info.tone + (n ? "" : " is-zero"), type: "button", "data-status": st, title: info.say
      }, [h("i", { "class": "dot" }), info.label, h("span", { "class": "badge", text: String(n) })]));
    });
  }

  function renderSensors(snap) {
    var series = HG.store.series(), sn = snap.sensors;
    function fill(key, text, sub, tone, th) {
      var c = V.sens[key];
      HG.text(c.val, text);
      c.val.className = "s-val " + (tone || "");
      HG.text(c.sub, sub);
      spark(c, series, key, th);
    }
    var b = num(sn.battery);
    fill("battery", fmt.temp(b),
      b === null ? "no battery" : lim(snap, "batteryEase", 37) + " slow · " + lim(snap, "batteryPause", 40) + " pause",
      toneFor(b, lim(snap, "batteryEase", 37), lim(snap, "batteryPause", 40)), lim(snap, "batteryEase", 37));
    var c = num(sn.chip);
    fill("chip", fmt.temp(c), "normal up to ~" + lim(snap, "chipEase", 105),
      toneFor(c, lim(snap, "chipCalm", 95), lim(snap, "chipEase", 105)), lim(snap, "chipEase", 105));
    var d = num(sn.ssd);
    fill("ssd", fmt.temp(d), d === null ? "no reading" : d >= 60 ? "warm" : "fine", d !== null && d >= 60 ? "tone-amber" : "tone-ok");
    var pr = num(sn.pressure), pp = lim(snap, "pressurePause", 3);
    fill("pressure", sn.pressureName || (pr === null ? "—" : "level " + pr),
      pr === null ? "no reading" : pr >= pp ? "throttling hard" : pr >= 2 ? "trimming speed" : "no throttling",
      pr === null ? "tone-dim" : pr >= pp ? "tone-red" : pr >= 2 ? "tone-amber" : "tone-ok", null);
    var w = num(snap.power.system);
    fill("system", fmt.watts(w), w === null ? "no power reading" : "processes " + fmt.watts(snap.power.processes), "tone-text", null);
    var span = series.length > 1 ? series[series.length - 1].t - series[0].t : 0;
    HG.text(V.sensStat, span > 90 ? "last " + fmt.duration(span) : "collecting…");
  }
  function spark(c, series, key, th) {
    var W = c.W || 120, H = c.H || 26;
    var pts = [], i, j;
    for (i = 0; i < series.length; i++) { var v = series[i][key]; if (v !== null && v !== undefined) pts.push([series[i].t, v]); }
    c.svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    if (pts.length < 2) {
      c.line.setAttribute("d", ""); c.area.setAttribute("d", "");
      c.th.setAttribute("x1", -1); c.th.setAttribute("x2", -1); c.dot.setAttribute("r", 0);
      return;
    }
    c.dot.setAttribute("r", 2);
    var n = Math.max(2, Math.floor(W / 2)), t0 = pts[0][0], span = Math.max(1, pts[pts.length - 1][0] - t0);
    var buckets = new Array(n);
    for (i = 0; i < pts.length; i++) {
      j = Math.min(n - 1, Math.floor((pts[i][0] - t0) / span * (n - 1) + 0.5));
      if (buckets[j] === undefined || pts[i][1] > buckets[j]) buckets[j] = pts[i][1];
    }
    var lo = Infinity, hi = -Infinity, list = [];
    for (j = 0; j < n; j++) if (buckets[j] !== undefined) { list.push([j, buckets[j]]); lo = Math.min(lo, buckets[j]); hi = Math.max(hi, buckets[j]); }
    var minSpan = { battery: 2, chip: 12, ssd: 4, pressure: 4, system: 8 }[key] || 2;
    if (key === "pressure") { lo = 0; hi = 4; }
    if (hi - lo < minSpan) { var mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    var pad = 3;
    function X(jj) { return jj / (n - 1) * (W - 4) + 1; }
    function Y(val) { return H - pad - (val - lo) / (hi - lo) * (H - pad * 2); }
    var d = "";
    list.forEach(function (q, k) {
      if (key === "pressure" && k) d += " H" + X(q[0]).toFixed(1) + " V" + Y(q[1]).toFixed(1);
      else d += (k ? " L" : "M") + X(q[0]).toFixed(1) + " " + Y(q[1]).toFixed(1);
    });
    c.line.setAttribute("d", d);
    c.area.setAttribute("d", d + " V" + H + " H" + X(list[0][0]).toFixed(1) + " Z");
    var last = list[list.length - 1];
    c.dot.setAttribute("cx", X(last[0]).toFixed(1)); c.dot.setAttribute("cy", Y(last[1]).toFixed(1));
    if (th != null && th >= lo && th <= hi) {
      var ty = Y(th).toFixed(1);
      c.th.setAttribute("x1", 0); c.th.setAttribute("x2", W); c.th.setAttribute("y1", ty); c.th.setAttribute("y2", ty);
    } else { c.th.setAttribute("x1", -1); c.th.setAttribute("x2", -1); }
  }

  var KIND = HG.dict({ info: "info", warn: "warn", slow: "slow", pause: "pause", resume: "resume", manual: "manual", guard: "guard", error: "error" });
  function renderLog(snap) {
    var evs = snap.events, last = evs[evs.length - 1];
    /* relative times ("1 d 2 h ago") are refreshed at most every 10 s */
    var key = evs.length + ":" + (last ? last.t + last.text : "") + ":" + Math.floor(HG.store.now() / 10);
    if (key === V.logKey) return;
    V.logKey = key;
    var rows = Math.max(3, Math.floor((V.logH || 110) / 19));
    var list = evs.slice().sort(function (a, b) { return b.t - a.t; }).slice(0, rows);
    V.logList.innerHTML = "";
    var now = HG.store.now();
    list.forEach(function (e) {
      V.logList.appendChild(h("li", { "class": "k-" + (KIND[e.kind] || "info"), title: e.text }, [
        h("span", { "class": "l-t", text: now - e.t > 72000 ? fmt.duration(now - e.t) + " ago" : fmt.clock(e.t) }),
        h("i", { "class": "l-k" }),
        h("span", { "class": "l-x", text: e.text })
      ]));
    });
    if (!list.length) V.logList.appendChild(h("li", { "class": "k-info" }, [h("span", { "class": "l-x", text: "Nothing logged yet." })]));
    HG.text(V.logStat, evs.length + " events, newest first");
  }

  /* ---------- inspector (click a source) ---------- */
  function select(key) {
    V.sel = key;
    V.confirm = null;
    V.inspKey = null;
    V.srcs.forEach(function (s) { s.node.root.classList.toggle("is-sel", s.key === key); s.g.classList.toggle("is-sel", s.key === key); });
    if (!key) { V.insp.hidden = true; return; }
    V.insp.hidden = false;
    renderInspector();
  }
  function hover(key) {
    if (key === V.hoverKey) return;
    V.hoverKey = key;
    /* hovering one source dims the others (0.3) and the rest (0.6), over 0.3 s */
    V.srcOrder.forEach(function (sx) { sx.hk.set(key && sx.key !== key ? 0.3 : 1, 300); });
    V.mainK.set(key ? 0.6 : 1, 300);
    V.cvDirty = true;
    V.srcs.forEach(function (s) { s.g.classList.toggle("is-hover", s.key === key); });
    V.svg.classList.toggle("has-hover", !!key);
  }
  function usingText(p) {
    return (p.status === "paused" ? "nothing while paused" : fmt.watts(p.watts) + " · " + fmt.pct(p.cpu) + " cpu · " +
      fmt.pct(p.pcore) + " on performance cores") + " · " + fmt.bytes(p.mem);
  }
  function renderInspector() {
    var src = V.srcs.get(V.sel), snap = V.snap;
    var p = src ? src.proc : null;
    var drill = !!(snap && snap.drill);
    var running = !!(snap && snap.guard.running) && !drill;
    if (V.confirm && performance.now() - V.confirmAt > 4000) V.confirm = null;
    var key = p ? [p.pid, p.status, p.manual, p.canPause, running, drill, V.confirm, p.why].join("|") : "gone";
    if (key === V.inspKey && V.inspLive) {
      HG.text(V.inspLive.using, usingText(p));
      HG.text(V.inspLive.running, num(p.started) !== null ? "for " + fmt.duration(HG.store.now() - p.started) : "—");
      return;
    }
    V.inspKey = key;
    V.inspLive = null;
    V.insp.innerHTML = "";
    if (!p) {
      V.insp.appendChild(h("div", { "class": "i-gone", text: "This process has exited." }));
      return;
    }
    var live = {};
    var info = HG.STATUS[p.status] || HG.STATUS.idle;
    V.insp.setAttribute("data-status", p.status);
    var x = h("button", { "class": "i-x icon-btn", type: "button", title: "Close (Esc)", text: "×" });
    x.addEventListener("click", function (e) { e.stopPropagation(); select(null); });
    V.insp.appendChild(h("div", { "class": "i-head" }, [
      h("span", { "class": "i-name", text: p.name }),
      h("span", { "class": "i-pid", text: "pid " + p.pid }),
      x
    ]));
    V.insp.appendChild(h("div", { "class": "i-cmd", text: p.cmd, title: p.cmd }));
    var dl = h("dl", { "class": "i-dl" });
    function row(k, v) { dl.appendChild(h("dt", { text: k })); var dd = h("dd", { text: v }); dl.appendChild(dd); return dd; }
    row("Folder", p.folder || "—");
    live.using = row("Using", usingText(p));
    live.running = row("Running", num(p.started) !== null ? "for " + fmt.duration(HG.store.now() - p.started) : "—");
    dl.appendChild(h("dt", { text: "Guard" }));
    dl.appendChild(h("dd", { "class": "i-why" }, [
      h("span", { "class": "pill tone-" + info.tone, text: p.manual ? "you " + info.label : info.label }),
      " " + title(p.why || info.say)
    ]));
    V.insp.appendChild(dl);

    var acts = h("div", { "class": "i-acts" });
    var protectedP = p.status === "protected";
    function btn(cmd, label, tone, enabled, why) {
      var b = h("button", { "class": "act tone-" + tone, type: "button", disabled: !enabled, title: why || "" }, label);
      b.addEventListener("click", function (e) {
        e.stopPropagation();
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
      });
      return b;
    }
    var held = isHeld(p);
    var canPause = running && !protectedP && p.canPause !== false && p.status !== "paused";
    acts.appendChild(btn("resume", "▶ resume", "green", running && held, held ? "" : "it isn't slowed or paused"));
    acts.appendChild(btn("slow", "◐ slow", "amber", running && !protectedP && p.status !== "slowed" && p.status !== "paused"));
    acts.appendChild(btn("pause", V.confirm === "pause" ? "■ yes, pause it" : "■ pause", "red", canPause,
      p.canPause === false ? "it was typed into a terminal, so it can only be slowed" : ""));
    acts.appendChild(btn("exclude", "never touch", "dim", running && !protectedP));
    V.insp.appendChild(acts);
    var note = drill ? "This is a drill: nothing here is really slowed or paused. Exit the drill to act for real." :
      !running ? "Start the guard to slow or pause anything." :
      protectedP ? "The guard never touches this process." :
      V.confirm === "pause" ? "Pausing freezes it in place; it keeps its memory and resumes where it left off." : "";
    if (note) V.insp.appendChild(h("div", { "class": "i-note", text: note }));
    V.inspLive = live;
    placeInspector();
  }
  function placeInspector() {
    if (!V.sel || V.insp.hidden) return;
    var src = V.srcs.get(V.sel), G = V.G;
    var y = src ? G.slotY(src.slot) : 40;
    var hgt = V.insp.offsetHeight || 220;
    V.insp.style.left = (G.valveX + 30) + "px";
    V.insp.style.top = HG.clamp(y - 28, 4, G.H - hgt - 4) + "px";
    V.insp.style.width = Math.max(300, Math.min(400, G.chipX - G.valveX - 60)) + "px";
  }

  /* ---------- per frame ---------- */
  function tick(dt) {
    if (!V || !V.G) return;
    /* a stale feed freezes the flow: nothing here is live any more */
    var still = HG.anim.reducedMotion || HG.feed.stale, k = Math.min(1, dt * 7), moved = false;
    var now = performance.now(), dirty = V.cvDirty;
    V.srcs.forEach(function (src) {
      if (Math.abs(src.sf - src.slot) > 0.002) {
        src.sf += (src.slot - src.sf) * k;
        if (Math.abs(src.sf - src.slot) <= 0.002) src.sf = src.slot;
        positionSrc(src);
        moved = true;
      }
      if (src.up.tick(dt, still, now)) dirty = true;
      if (src.down.tick(dt, still, now)) dirty = true;
      if (src.toP.tick(dt, still, now)) dirty = true;
    });
    /* fades in progress (sources entering or leaving, hover dimming, dots) */
    for (var j = 0; j < V.srcOrder.length && !dirty; j++) {
      var sx = V.srcOrder[j];
      if (sx.fade.busy(now) || sx.hk.busy(now) || sx.teeE.c[0].busy(now) || sx.teeP.c[0].busy(now)) dirty = true;
    }
    if (V.mainK.busy(now) || V.waveFade.c.some(function (f) { return f.busy(now); })) dirty = true;
    if (moved) { renderHeaders(); dirty = true; }
    for (var i = 0; i < V.mainPipes.length; i++) if (V.mainPipes[i].tick(dt, still, now)) dirty = true;
    if (V.tankTarget != null && V.tankLevel != null && Math.abs(V.tankTarget - V.tankLevel) > 0.2) {
      V.tankLevel += (V.tankTarget - V.tankLevel) * Math.min(1, dt * 3);
      drawTankLevel();
    }
    if (V.tankWaveWl && !still) { V.wavePhase = (V.wavePhase + dt * 9) % V.tankWaveWl; dirty = true; }
    if (syncSignal()) { V.sigOff = ((V.sigOff || 0) - dt * 10) % 60; dirty = true; }
    V.cdT = (V.cdT || 0) + dt;
    if (V.cdT >= 0.25) { V.cdT = 0; updateCountdown(); }
    if (dirty) drawComets();
  }

  /* ---------- the moving comets, all on one canvas ---------- */
  var NO_DASH = [], SIG_DASH = [1.5, 3.5];
  function dot(ctx, x, y, r, fill, sw) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = sw;
    ctx.strokeStyle = "#080b09";
    ctx.stroke();
  }
  function drawComets() {
    var ctx = V.ctx, G = V.G;
    V.cvDirty = false;
    if (!ctx || !G) return;
    ctx.setTransform(V.dpr, 0, 0, V.dpr, -G.cx0 * V.dpr, 0);
    ctx.clearRect(G.cx0, 0, G.cw, G.H);
    ctx.lineJoin = "round";
    ctx.lineCap = "butt";
    /* sources first (each with its tee dots on top), then the headers, exits
       and trunk, then the ports and the junction: the SVG's old layer order */
    var now = performance.now();
    if (V.sigMoving) drawSignal(ctx, G);
    for (var i = 0; i < V.srcOrder.length; i++) {
      var src = V.srcOrder[i], k = src.fade.value(now) * src.hk.value(now);
      if (k < 0.01 || src.y == null) continue;
      src.up.draw(ctx, k, now); src.down.draw(ctx, k, now); src.toP.draw(ctx, k, now);
      ctx.setLineDash(NO_DASH);
      ctx.globalAlpha = k;
      dot(ctx, G.xE, src.y, 3, rgbAt(src.teeE, now), 1.6);
      dot(ctx, G.xP, src.y, 3, rgbAt(src.teeP, now), 1.6);
    }
    var mk = V.mainK.value(now);
    for (i = 0; i < V.mainPipes.length; i++) V.mainPipes[i].draw(ctx, mk, now);
    ctx.setLineDash(NO_DASH);
    ctx.globalAlpha = 1;
    ["e", "p"].forEach(function (key) {
      var b = V.hdr[key].portBox;
      if (!b) return;
      ctx.fillStyle = b[3];
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(b[0], b[1], 4, b[2], 1); else ctx.rect(b[0], b[1], 4, b[2]);
      ctx.fill();
    });
    if (V.junctionFill) dot(ctx, G.junctionX, G.trunkY, 4.5, V.junctionFill, 2);
    /* the battery's surface, inside the vessel */
    if (V.waveP2 && V.tankClip2 && V.waveColor) {
      ctx.save();
      ctx.clip(V.tankClip2);
      ctx.translate(Math.round(V.wavePhase || 0), 0);
      ctx.globalAlpha = V.mainK.value(now);
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.strokeStyle = rgbAt(V.waveFade, now);
      ctx.stroke(V.waveP2);
      ctx.restore();
    }
  }
  /* the guard's control line moves (drawn on the canvas) only while it is
     acting and frames are running; otherwise the still SVG line shows */
  function syncSignal() {
    var moving = !!(V.acting && HG.anim.running && !HG.anim.reducedMotion && !HG.feed.stale);
    HG.attr(V.svg, "data-sigcanvas", moving ? "yes" : "no");
    V.sigMoving = moving;
    return moving;
  }
  /* the dotted control line from the guard to the valves, moving */
  function drawSignal(ctx, G) {
    var bus = V.bus.getAttribute("d");
    if (!bus) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineWidth = 1.15;
    ctx.strokeStyle = "rgb(255,136,64)";
    ctx.setLineDash(SIG_DASH);
    ctx.lineDashOffset = Math.round(V.sigOff || 0);
    /* the bus: under every tube it crosses, like the SVG layer order */
    var gaps = [];
    V.srcOrder.forEach(function (src) {
      if (src.y == null || src.fade.to === 0) return;
      var hw = (src.up.wTube || src.up.w) / 2 + 3;
      gaps.push([src.y - hw, src.y + hw]);
    });
    gaps.sort(function (a, b) { return a[0] - b[0]; });
    ctx.globalAlpha = 0.95;
    var gy = Math.round(G.guardH * 0.5);
    ctx.beginPath(); ctx.moveTo(G.guardX, gy); ctx.lineTo(G.busX, gy); ctx.stroke();
    var y0 = V.busMinY, y1 = V.busMaxY;
    if (y0 != null) {
      ctx.beginPath();
      var y = y0;
      gaps.forEach(function (gp) {
        if (gp[1] < y || gp[0] > y1) return;
        if (gp[0] > y) { ctx.moveTo(G.busX, y); ctx.lineTo(G.busX, gp[0]); }
        y = Math.max(y, gp[1]);
      });
      if (y < y1) { ctx.moveTo(G.busX, y); ctx.lineTo(G.busX, y1); }
      ctx.stroke();
    }
    /* taps to each valve the guard can drive (brighter where it is holding) */
    V.srcs.forEach(function (src) {
      var on = src.tap["__a_data-on"];
      if (on !== "yes" && on !== "held") return;
      ctx.globalAlpha = on === "held" ? 1 : 0.45;
      ctx.beginPath(); ctx.moveTo(G.busX, src.y - 15); ctx.lineTo(G.valveX - 5.5, src.y - 15); ctx.stroke();
    });
    ctx.restore();
  }

  HG.flow = { mount: mount, unmount: unmount, widthFor: widthFor, heatRGB: heatRGB };
  HG.tabs.register("flow", { label: "Flow", order: 0, count: null, mount: mount, unmount: unmount });
})();
