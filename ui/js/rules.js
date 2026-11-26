/* RULES: what the guard will do and when, one plain sentence per rule, each
   with a live gauge showing where this Mac is right now. Numbers come from
   the snapshot's limits, so the page always says what the guard really uses. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num;
  var PRESSURE = [["nominal", "no throttling"], ["moderate", "a little"], ["heavy", "trimming speed"], ["trapping", "holding back hard"], ["sleeping", "near shutdown"]];

  function L(s, k, d) { var v = num(s.limits[k]); return v === null ? d : v; }
  function pct(v, lo, hi) { return (HG.clamp((v - lo) / (hi - lo), 0, 1) * 100).toFixed(2) + "%"; }
  function cap(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  /* a sentence with the numbers set apart: parts are strings or [text] for a value */
  function sentence(parts) {
    return h("p", { "class": "r-text" }, parts.map(function (x) { return Array.isArray(x) ? h("b", { text: x[0] }) : x; }));
  }
  function under(folder, root) {
    if (!folder || !root) return false;
    var r = root.replace(/\/+$/, "");
    return folder === r || folder.indexOf(r + "/") === 0;
  }

  var V = null;

  /* ---------- a horizontal scale: zones, marks, a fill and a pointer ---------- */
  function Scale(lo, hi, marks, zones) {
    var s = this;
    s.lo = lo; s.hi = hi;
    s.fill = h("i", { "class": "sc-fill" });
    s.ptr = h("i", { "class": "sc-ptr" });
    s.val = h("span", { "class": "sc-val" });
    var track = h("div", { "class": "sc-track" }, zones.map(function (z) {
      return h("i", { "class": "sc-zone tone-" + z[2], style: "left:" + pct(z[0], lo, hi) + ";right:" + (100 - parseFloat(pct(Math.min(z[1], hi), lo, hi))).toFixed(2) + "%" });
    }).concat([s.fill]));
    s.el = h("div", { "class": "scale", "data-gauge": "" }, [
      h("div", { "class": "sc-top" }, [s.ptrWrap = h("span", { "class": "sc-ptrwrap" }, [s.val, s.ptr])]),
      track,
      h("div", { "class": "sc-marks" }, marks.map(function (m) {
        return h("span", { "class": "sc-mark tone-" + m[2], style: "left:" + pct(m[0], lo, hi) }, [h("i"), h("span", { text: m[1] })]);
      }).concat([
        marks.some(function (m) { return (m[0] - lo) / (hi - lo) < 0.1; }) ? null : h("span", { "class": "sc-end sc-lo", text: String(lo) }),
        marks.some(function (m) { return (hi - m[0]) / (hi - lo) < 0.14; }) ? null : h("span", { "class": "sc-end sc-hi", text: String(hi) })
      ]))
    ]);
  }
  Scale.prototype.set = function (v, text, tone) {
    var none = v === null;
    this.el.classList.toggle("is-none", none);
    HG.attr(this.el, "data-value", none ? "" : String(v));
    HG.attr(this.el, "data-tone", tone || "ok");
    this.fill.style.transform = "scaleX(" + (none ? 0 : parseFloat(pct(v, this.lo, this.hi)) / 100).toFixed(4) + ")";
    this.ptrWrap.style.left = none ? "0" : pct(v, this.lo, this.hi);
    HG.text(this.val, text);
  };

  /* ---------- cards ---------- */
  function card(id, title) {
    var c = { id: id };
    c.pill = h("span", { "class": "pill" });
    c.textSlot = h("div", { "class": "r-textslot" });
    c.gauge = h("div", { "class": "r-gauge" });
    c.read = h("div", { "class": "r-read" });
    c.el = h("article", { "class": "rule", "data-rule": id }, [
      h("div", { "class": "r-head" }, [h("span", { "class": "sec-label", text: title }), c.pill]),
      c.textSlot, c.gauge, c.read
    ]);
    return c;
  }
  function setState(c, st, pillText, tone) {
    HG.attr(c.el, "data-state", st);
    HG.text(c.pill, pillText);
    c.pill.className = "pill tone-" + tone;
  }
  function setText(c, key, parts) {
    if (c.textKey === key) return;
    c.textKey = key;
    c.textSlot.textContent = "";
    c.textSlot.appendChild(sentence(parts));
  }

  function mount(el) {
    V = { el: el, cards: {} };
    V.off = h("div", { "class": "rules-off", hidden: true, text: "The guard isn't running, so none of these rules are acting right now. They show what it will do once it starts." });
    V.grid = h("div", { "class": "rules-grid" });
    [["battery", "Battery"], ["warning", "Early warning"], ["chip", "Chip"], ["pressure", "macOS throttling"], ["cpu", "Busy threshold"],
     ["roots", "Project folders"], ["protected", "Never touched"], ["manual", "Your own holds"], ["timing", "Timing and snooze"]
    ].forEach(function (d) { var c = card(d[0], d[1]); V.cards[d[0]] = c; V.grid.appendChild(c.el); });
    V.root = h("section", { "class": "rules-view" }, [
      h("div", { "class": "sec-head" }, [h("span", { "class": "sec-title", text: "Rules" }),
        h("span", { "class": "micro", text: "what the guard does and when, with where this Mac is right now" })]),
      h("div", { "class": "rules-scroll" }, [V.off, V.grid])
    ]);
    el.appendChild(V.root);
    /* everything here moves once per reading; no animation loop needed */
    V.offSnap = HG.on("snapshot", render);
    var s = HG.store.get();
    if (s) render(s);
  }
  function unmount() {
    if (!V) return;
    V.offSnap();
    V.root.remove();
    V = null;
  }

  function render(s) {
    if (!V) return;
    V.snap = s;
    V.off.hidden = !!s.guard.running;
    V.grid.classList.toggle("is-off", !s.guard.running);
    [battery, warning, chip, pressure, cpu, roots, protectedRule, manual, timing].forEach(function (fn) {
      try { fn(s); } catch (e) { if (window.console) console.error(e); }
    });
  }

  function battery(s) {
    var c = V.cards.battery, calm = L(s, "batteryCalm", 35), ease = L(s, "batteryEase", 37), pause = L(s, "batteryPause", 40);
    var key = [calm, ease, pause].join();
    setText(c, key, ["When the battery reaches ", [ease + " °C"], ", the guard moves busy project work to the efficiency cores. At ",
      [pause + " °C"], " it pauses that work. Once the battery is back under ", [calm + " °C"], ", everything resumes. ",
      "A command you type into a terminal is only slowed, never paused, but the heavy programs it starts can be paused; start it with ",
      ["heat run"], " to have the whole job paused cleanly."]);
    if (c.gKey !== key) {
      c.gKey = key;
      c.scale = new Scale(25, 45, [[calm, String(calm), "green"], [ease, ease + " slow", "amber"], [pause, pause + " pause", "red"]],
        [[calm, ease, "warm"], [ease, pause, "amber"], [pause, 45, "red"]]);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.scale.el);
    }
    var b = num(s.sensors.battery);
    if (b === null) {
      c.scale.set(null, "no battery");
      setState(c, "off", "no battery", "dim");
      HG.text(c.read, "This Mac has no battery, so the guard goes by the chip and macOS instead.");
      return;
    }
    var st = b >= pause ? ["hot", "pausing", "red"] : b >= ease ? ["warm", "slowing", "amber"] : b >= calm ? ["warm", "warm", "amber"] : ["ok", "calm", "green"];
    c.scale.set(Math.round(b * 10) / 10, fmt.temp(b), st[0]);
    setState(c, st[0], st[1], st[2]);
    var tr = num(s.sensors.trend), eta = num(s.sensors.etaMinutes);
    var dist = b < ease ? (ease - b).toFixed(1) + " °C below the slow mark" : b < pause ? (pause - b).toFixed(1) + " °C below the pause mark" : "over the pause mark";
    var trend = tr === null ? "" : tr >= 0.3 ? ", warming " + tr.toFixed(1) + " °C per 10 min" : tr <= -0.3 ? ", cooling " + Math.abs(tr).toFixed(1) + " °C per 10 min" : ", steady";
    HG.text(c.read, "Now " + fmt.temp(b) + ", " + dist + trend + (eta !== null ? "; " + ease + " °C in about " + Math.round(eta) + " min" : "") + ".");
  }

  /* the guard's early warning: near the calm mark, warming steadily, and on
     course to reach the slow mark soon */
  var WARN_SLOPE = 0.5, WARN_ETA = 15;
  function warning(s) {
    var c = V.cards.warning, calm = L(s, "batteryCalm", 35), ease = L(s, "batteryEase", 37);
    var key = [calm, ease].join();
    setText(c, key, ["Before anything is slowed, the guard warns you when the battery is over ", [(calm - 2) + " °C"],
      ", warming by ", [WARN_SLOPE + " °C"], " or more every 10 minutes, and on course to reach ", [ease + " °C"], " within ", [WARN_ETA + " min"], "."]);
    if (c.gKey !== key) {
      c.gKey = key;
      c.scale = new Scale(-2, 2, [[0, "steady", "dim"], [WARN_SLOPE, "+" + WARN_SLOPE + " warn", "amber"]], [[WARN_SLOPE, 2, "warm"]]);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.scale.el);
    }
    var b = num(s.sensors.battery), tr = num(s.sensors.trend), eta = num(s.sensors.etaMinutes);
    if (b === null) { c.scale.set(null, "no battery"); setState(c, "off", "no battery", "dim"); HG.text(c.read, "No battery, so no early warning."); return; }
    if (tr === null) { c.scale.set(null, "measuring…"); setState(c, "ok", "measuring", "dim"); HG.text(c.read, "The trend needs a few minutes of readings."); return; }
    var on = s.guard.warnings.length > 0 || (b >= calm - 2 && tr >= WARN_SLOPE && eta !== null && eta <= WARN_ETA);
    c.scale.set(Math.round(HG.clamp(tr, -2, 2) * 10) / 10, (tr >= 0 ? "+" : "−") + Math.abs(tr).toFixed(1) + " °C / 10 min", on ? "warm" : "ok");
    setState(c, on ? "warm" : "ok", on ? "warning" : "quiet", on ? "amber" : "green");
    HG.text(c.read, on ? cap(s.guard.warnings[0] || "battery warming " + tr.toFixed(1) + " °C per 10 min, " + ease + " °C in about " + Math.round(eta) + " min") + "." :
      "Now " + fmt.temp(b) + (tr >= 0.3 ? ", warming " : tr <= -0.3 ? ", cooling " : ", steady at ") + Math.abs(tr).toFixed(1) + " °C per 10 min. No warning.");
  }

  function chip(s) {
    var c = V.cards.chip, calm = L(s, "chipCalm", 95), ease = L(s, "chipEase", 105);
    var key = [calm, ease].join();
    setText(c, key, ["If the chip reaches ", [ease + " °C"], ", the guard moves project work to the efficiency cores. It lets go once the chip is under ",
      [calm + " °C"], ". A busy chip runs hot for a while without harm, so this one only catches long, heavy spells."]);
    if (c.gKey !== key) {
      c.gKey = key;
      c.scale = new Scale(30, 110, [[calm, calm + " calm", "green"], [ease, ease + " slow", "amber"]], [[calm, ease, "amber"], [ease, 110, "red"]]);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.scale.el);
    }
    var v = num(s.sensors.chip);
    if (v === null) { c.scale.set(null, "no reading"); setState(c, "off", "no reading", "dim"); HG.text(c.read, "No chip temperature in this reading."); return; }
    var st = v >= ease ? ["hot", "slowing", "red"] : v >= calm ? ["warm", "warm", "amber"] : ["ok", "fine", "green"];
    c.scale.set(Math.round(v * 10) / 10, fmt.temp(v), st[0]);
    setState(c, st[0], st[1], st[2]);
    HG.text(c.read, "Now " + fmt.temp(v) + (v < calm ? ", " + Math.round(ease - v) + " °C below the slow mark." : v < ease ? ", over the calm mark." : ", over the slow mark."));
  }

  function pressure(s) {
    var c = V.cards.pressure, pp = Math.round(L(s, "pressurePause", 3));
    var name = (PRESSURE[pp] || ["level " + pp])[0];
    var chipMin = Math.round(L(s, "pressureChipMin", 85)), calm = L(s, "batteryCalm", 35);
    var key = pp + ":" + chipMin + ":" + calm;
    /* macOS has said "trapping" with nothing hot, so its word alone pauses nothing */
    setText(c, key, ["If macOS says it is throttling the Mac hard (", ["“" + name + "”"], " or worse) on two checks in a row, the guard pauses project work, as long as something is really hot: the chip at ",
      [chipMin + " °C"], " or more, or the battery at ", [calm + " °C"], "."]);
    if (c.gKey !== String(pp)) {
      c.gKey = String(pp);
      c.segs = PRESSURE.map(function (p, i) {
        return h("span", { "class": "pr-seg" + (i >= pp ? " is-limit" : ""), title: cap(p[1]) }, [h("i"), h("span", { "class": "pr-name", text: p[0] })]);
      });
      c.pg = h("div", { "class": "pressure-g", "data-gauge": "" }, c.segs);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.pg);
    }
    var pr = num(s.sensors.pressure);
    HG.attr(c.pg, "data-value", pr === null ? "" : String(pr));
    c.segs.forEach(function (seg, i) {
      seg.classList.toggle("is-on", pr !== null && i <= pr);
      seg.classList.toggle("is-now", pr !== null && i === pr);
    });
    if (pr === null) { setState(c, "off", "no reading", "dim"); HG.text(c.read, "macOS didn't report a throttling level in this reading."); return; }
    var st = pr >= pp ? ["hot", "pausing", "red"] : pr >= 2 ? ["warm", "trimming", "amber"] : ["ok", "fine", "green"];
    setState(c, st[0], st[1], st[2]);
    var nm = PRESSURE[pr] || ["level " + pr, ""];
    HG.text(c.read, "Now “" + nm[0] + "”" + (nm[1] ? ": " + nm[1] : "") + (pr < pp ? ", " + (pp - pr) + (pp - pr === 1 ? " step" : " steps") + " below the pause level." : "."));
  }

  function cpu(s) {
    var c = V.cards.cpu, min = L(s, "minCPUPercent", 25);
    setText(c, String(min), ["Only processes using at least ", [min + "%"], " of one core count as busy. Quieter ones are left alone, even inside your project folders."]);
    var MAX = 200;
    if (c.gKey !== String(min)) {
      c.gKey = String(min);
      c.track = h("div", { "class": "cpu-track" });
      c.thr = h("i", { "class": "cpu-thr", style: "left:" + pct(min, 0, MAX) }, h("span", { text: min + "%" }));
      c.cg = h("div", { "class": "cpu-g", "data-gauge": "" }, [c.track, c.thr,
        h("div", { "class": "cpu-axis" }, [h("span", { text: "0" }), h("span", { text: "100%" }), h("span", { text: MAX + "%+" })])]);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.cg);
      c.ticks = [];
    }
    var procs = s.processes.filter(function (p) { return p.cpu >= 0.5; }).sort(function (a, b) { return b.cpu - a.cpu; }).slice(0, 60);
    while (c.ticks.length < procs.length) { var t = h("i", { "class": "cpu-tick" }); c.track.appendChild(t); c.ticks.push(t); }
    c.ticks.forEach(function (t, i) {
      var p = procs[i];
      t.hidden = !p;
      if (!p) return;
      t.style.left = pct(Math.min(p.cpu, MAX), 0, MAX);
      HG.attr(t, "data-busy", p.cpu >= min ? "yes" : "no");
      HG.attr(t, "title", p.name + " · " + fmt.pct(p.cpu));
    });
    var busy = s.processes.filter(function (p) { return p.cpu >= min; });
    HG.attr(c.cg, "data-value", String(busy.length));
    setState(c, "ok", busy.length + " busy", busy.length ? "green" : "dim");
    HG.text(c.read, busy.length ? "Busy now: " + busy.slice(0, 4).map(function (p) { return p.name + " " + fmt.pct(p.cpu); }).join(", ") + (busy.length > 4 ? " and " + (busy.length - 4) + " more" : "") + "."
      : "Nothing is over " + min + "% right now.");
  }

  function roots(s) {
    var c = V.cards.roots, rs = s.limits.roots;
    var key = rs.join("\n");
    var list = rs.length ? rs.map(function (r, i) { return i === 0 ? [[r]] : i === rs.length - 1 ? [" and ", [r]] : [", ", [r]]; }) : [[["no folders set"]]];
    var parts = ["The guard only acts on work inside your project folders: "];
    list.forEach(function (x) { x.forEach(function (y) { parts.push(y); }); });
    parts.push(". Anything busy elsewhere is reported here but never touched.");
    setText(c, key, parts);
    if (c.gKey !== key) {
      c.gKey = key;
      c.rows = rs.map(function (r) {
        var o = {};
        o.el = h("div", { "class": "root-row" }, [h("span", { "class": "root-name", text: r, title: r }), h("span", { "class": "root-bar" }, o.bar = h("i")), o.txt = h("span", { "class": "root-txt" })]);
        return o;
      });
      c.other = {};
      c.other.el = h("div", { "class": "root-row is-other" }, [h("span", { "class": "root-name", text: "elsewhere" }), h("span", { "class": "root-bar" }, c.other.bar = h("i")), c.other.txt = h("span", { "class": "root-txt" })]);
      c.rg = h("div", { "class": "roots-g", "data-gauge": "" }, c.rows.map(function (o) { return o.el; }).concat([c.other.el]));
      c.gauge.textContent = "";
      c.gauge.appendChild(c.rg);
    }
    HG.attr(c.rg, "data-value", String(rs.length));
    var min = L(s, "minCPUPercent", 25), total = 0, stats = rs.map(function () { return { n: 0, busy: 0, w: 0 }; }), other = { n: 0, busy: 0, w: 0 };
    s.processes.forEach(function (p) {
      total += p.watts;
      var i = -1;
      for (var k = 0; k < rs.length; k++) if (under(p.folder, rs[k])) { i = k; break; }
      var st = i >= 0 ? stats[i] : other;
      st.n++; st.w += p.watts; if (p.cpu >= min) st.busy++;
    });
    function fill(o, st) {
      o.bar.style.transform = "scaleX(" + (total > 0 ? st.w / total : 0).toFixed(4) + ")";
      HG.text(o.txt, st.n + (st.n === 1 ? " process" : " processes") + (st.busy ? " · " + st.busy + " busy" : "") + " · " + fmt.watts(st.w));
    }
    c.rows.forEach(function (o, i) { fill(o, stats[i]); });
    fill(c.other, other);
    setState(c, rs.length ? "ok" : "off", rs.length + (rs.length === 1 ? " folder" : " folders"), rs.length ? "green" : "dim");
    var inside = stats.reduce(function (a, b) { return a + b.w; }, 0);
    HG.text(c.read, total > 0 ? Math.round(inside / total * 100) + "% of your processes' power is inside these folders right now." : "");
  }

  function protectedRule(s) {
    var c = V.cards.protected;
    setText(c, "p", ["The guard never touches shells, terminals, itself, the programs you mark as protected, or the tool servers they start (and what those start); ",
      "commands they run through a shell are project work as usual. You can add any program with ", ["never touch"], " on the Processes tab."]);
    var groups = {}, n = 0;
    s.processes.forEach(function (p) {
      if (p.status !== "protected") return;
      n++;
      var why = cap(p.why || "protected");
      var g = groups[why] = groups[why] || { names: {}, n: 0 };
      g.n++;
      g.names[p.name] = (g.names[p.name] || 0) + 1;
    });
    var ex = HG.processes ? Object.keys(HG.processes.state.excluded) : [];
    var key = JSON.stringify(groups) + ex.join();
    if (key !== c.gKey) {
      c.gKey = key;
      var list = h("div", { "class": "prot-g", "data-gauge": "" });
      Object.keys(groups).sort(function (a, b) { return groups[b].n - groups[a].n; }).slice(0, 5).forEach(function (why) {
        var g = groups[why], names = Object.keys(g.names).sort(function (a, b) { return g.names[b] - g.names[a]; });
        list.appendChild(h("div", { "class": "prot-row" }, [
          h("span", { "class": "prot-n", text: String(g.n) }),
          h("span", { "class": "prot-why", text: why, title: why }),
          h("span", { "class": "prot-names", text: names.slice(0, 4).map(function (x) { return x + (g.names[x] > 1 ? " ×" + g.names[x] : ""); }).join(", ") + (names.length > 4 ? ", …" : "") })
        ]));
      });
      if (ex.length) list.appendChild(h("div", { "class": "prot-row is-you" }, [h("span", { "class": "prot-n", text: String(ex.length) }),
        h("span", { "class": "prot-why", text: "You asked never to touch" }), h("span", { "class": "prot-names", text: ex.join(", ") })]));
      if (!n && !ex.length) list.appendChild(h("div", { "class": "prot-row" }, [h("span", { "class": "prot-why", text: "Nothing protected is running." })]));
      c.gauge.textContent = "";
      c.gauge.appendChild(list);
      c.pg = list;
    }
    HG.attr(c.pg, "data-value", String(n));
    setState(c, "ok", n + " now", n ? "pink" : "dim");
    HG.text(c.read, n ? n + " of your processes are protected right now." : "");
  }

  function manual(s) {
    var c = V.cards.manual;
    setText(c, "m", ["Anything you pause or slow by hand stays that way until you resume it. If you resume something the guard held, it leaves that process alone until it exits."]);
    var mine = s.processes.filter(function (p) { return p.manual; }), exempt = s.processes.filter(function (p) { return p.exempt; });
    var key = mine.map(function (p) { return p.pid + p.status; }).join() + "|" + exempt.map(function (p) { return p.pid; }).join();
    if (key !== c.gKey) {
      c.gKey = key;
      var list = h("div", { "class": "prot-g", "data-gauge": "" });
      mine.slice(0, 4).forEach(function (p) {
        list.appendChild(h("div", { "class": "prot-row" }, [h("span", { "class": "pill tone-" + HG.STATUS[p.status].tone, text: p.status }),
          h("span", { "class": "prot-why", text: p.name + " (pid " + p.pid + ")" }), h("span", { "class": "prot-names", text: "until you resume it" })]));
      });
      exempt.slice(0, 3).forEach(function (p) {
        list.appendChild(h("div", { "class": "prot-row" }, [h("span", { "class": "pill tone-dim", text: "left alone" }),
          h("span", { "class": "prot-why", text: p.name + " (pid " + p.pid + ")" }), h("span", { "class": "prot-names", text: "until it exits" })]));
      });
      if (!mine.length && !exempt.length) list.appendChild(h("div", { "class": "prot-row" }, [h("span", { "class": "prot-why", text: "You aren't holding anything." })]));
      c.gauge.textContent = "";
      c.gauge.appendChild(list);
      c.mg = list;
    }
    HG.attr(c.mg, "data-value", String(mine.length));
    setState(c, mine.length ? "warm" : "ok", mine.length ? mine.length + " held by you" : "none", mine.length ? "amber" : "dim");
    HG.text(c.read, "");
  }

  function timing(s) {
    var c = V.cards.timing, g = s.guard, iv = num(g.interval) || 20;
    setText(c, String(iv), ["The guard checks every ", [iv + " s"], ". It steps up as soon as a limit is crossed and steps back down only once things are clearly cooler. Snooze stops it acting for a while (up to a day)."]);
    if (!c.bar) {
      c.bar = h("i");
      c.tg = h("div", { "class": "timing-g", "data-gauge": "" }, [h("span", { "class": "lbl", text: "Next check" }), h("span", { "class": "t-bar" }, c.bar), c.next = h("span", { "class": "t-next" })]);
      c.gauge.textContent = "";
      c.gauge.appendChild(c.tg);
    }
    var until = num(g.snoozedUntil), now = HG.store.now();
    var snoozed = until !== null && until > now;
    if (!g.running) setState(c, "off", "guard off", "dim");
    else if (snoozed) setState(c, "warm", "snoozed", "amber");
    else setState(c, "ok", "every " + iv + " s", "green");
    HG.text(c.read, !g.running ? "The guard isn't running." : snoozed ? "Snoozed until " + fmt.clock(until).slice(0, 5) + ": nothing will be slowed or paused for " + fmt.duration(until - now) + "." :
      "Last check " + fmt.ago(g.lastCheck) + ".");
    countdown();
  }
  function countdown() {
    if (!V || !V.snap) return;
    var c = V.cards.timing, g = V.snap.guard;
    if (!c.bar) return;
    var next = num(g.nextCheck), iv = num(g.interval) || 20;
    if (!g.running || next === null) { c.bar.style.width = "0"; HG.text(c.next, "—"); HG.attr(c.tg, "data-value", ""); return; }
    var left = next - HG.store.now();
    c.bar.style.width = (HG.clamp(1 - left / iv, 0, 1) * 100).toFixed(1) + "%";
    HG.text(c.next, left <= 0 ? "now" : Math.ceil(left) + " s");
    HG.attr(c.tg, "data-value", String(Math.max(0, Math.ceil(left))));
  }

  HG.rules = {};
  HG.tabs.register("rules", { label: "Rules", order: 30, count: null, mount: mount, unmount: unmount });
})();
