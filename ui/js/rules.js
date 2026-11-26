/* RULES: what the guard will do and when, one box per rule: a plain sentence
   (its numbers in bright), a text gauge showing where this Mac is right now,
   and a reading. Numbers come from the snapshot's limits, so the page always
   says what the guard really uses. Everything moves once per reading. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num, G = HG.grid;
  var PRESSURE = [["nominal", "no throttling"], ["moderate", "a little"], ["heavy", "trimming speed"], ["trapping", "holding back hard"], ["sleeping", "near shutdown"]];
  var RULES = [["battery", "battery"], ["warning", "early warning"], ["chip", "chip"], ["pressure", "macOS throttling"], ["cpu", "busy threshold"],
    ["roots", "project folders"], ["protected", "never touched"], ["manual", "your own holds"], ["timing", "timing and snooze"]];

  function L(s, k, d) { var v = num(s.limits[k]); return v === null ? d : v; }
  function cap(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  function under(folder, root) {
    if (!folder || !root) return false;
    var r = root.replace(/\/+$/, "");
    return folder === r || folder.indexOf(r + "/") === 0;
  }
  function toneOf(st) { var t = (HG.STATUS[st] || HG.STATUS.idle).tone; return "tone-" + (t === "dim" ? "olive" : t); }

  var V = null;

  function mount(el) {
    G.ready();
    V = { el: el, cards: {}, C: 0, R: 0, headSt: {} };
    V.root = h("section", { "class": "rules-view gview" });
    V.host = h("div", { "class": "ghost" });
    V.head = h("div", { "class": "rules-head" });
    V.off = h("div", { "class": "gl rules-off tone-amber", hidden: true, text: "The guard isn't running, so none of these rules are acting right now. They show what it will do once it starts." });
    V.grid = h("div", { "class": "rules-grid" });
    V.scroll = h("div", { "class": "rules-scroll" }, [V.off, V.grid]);
    RULES.forEach(function (d) {
      var c = { id: d[0], title: d[1], st: {} };
      c.el = h("article", { "class": "rule", "data-rule": d[0] });
      V.cards[d[0]] = c;
      V.grid.appendChild(c.el);
    });
    V.host.appendChild(V.head);
    V.host.appendChild(h("div", { "class": "gl" }));
    V.host.appendChild(V.scroll);
    V.root.appendChild(V.host);
    el.appendChild(V.root);
    /* everything here moves once per reading; no animation loop needed */
    V.offSnap = HG.on("snapshot", render);
    if (window.ResizeObserver) { V.ro = new ResizeObserver(function () { size(); }); V.ro.observe(V.root); }
    else { V.onResize = size; window.addEventListener("resize", V.onResize); }
    size();
    var s = HG.store.get();
    if (s) render(s);
  }
  function unmount() {
    if (!V) return;
    V.offSnap();
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }

  function size() {
    if (!V) return;
    var fit = G.place(V.root, V.host, true), C = fit.C, R = fit.R;
    if (C < 60 || R < 10) return;
    V.scroll.style.height = (R - 2) * G.ch + "px";
    if (C === V.C && R === V.R) return;
    V.C = C; V.R = R;
    V.n = C >= 165 ? 3 : 2;
    V.w = Math.floor((C - (V.n - 1) * 2) / V.n);
    V.grid.style.gridTemplateColumns = "repeat(" + V.n + ", " + V.w * G.cw + "px)";
    var hb = new G.Buf(C, 1), x = hb.put(0, 0, "RULES", "tone-bright sec-title");
    hb.put(x + 3, 0, "what the guard does and when, with where this Mac is right now", "tone-dim");
    G.paint(V.head, hb, V.headSt);
    if (V.snap) render(V.snap);
  }

  function render(s) {
    if (!V || !V.w) { if (V) V.snap = s; return; }
    V.snap = s;
    V.off.hidden = !!s.guard.running;
    var built = RULES.map(function (d) {
      var fn = RENDER[d[0]], c = V.cards[d[0]];
      try { return { c: c, b: fn(s, V.w - 4) }; } catch (e) { if (window.console) console.error(e); return null; }
    });
    /* boxes in a row share a height */
    for (var i = 0; i < built.length; i += V.n) {
      var row = built.slice(i, i + V.n).filter(Boolean);
      var hgt = Math.max.apply(null, row.map(function (x) { return lines(x.b).length; }));
      row.forEach(function (x) { paintCard(x.c, x.b, hgt, s); });
    }
  }
  /* a card's lines: the sentence, a blank, the gauge, the reading */
  function lines(b) {
    var out = [];
    b.text.forEach(function (ln) { out.push(ln); });
    out.push([]);
    b.gauge.forEach(function (ln) { out.push(ln); });
    if (b.read) G.wrap(b.read, b.inner, 3).forEach(function (ln) { out.push([[ln, "tone-dim r-read"]]); });
    return out;
  }
  function paintCard(c, b, hgt, s) {
    var ls = lines(b), W = V.w, buf = new G.Buf(W, hgt + 2);
    buf.box(0, 0, W, hgt + 2, b.state[0] === "hot" ? "tone-red" : b.state[0] === "warm" ? "tone-amber" : "tone-line");
    buf.put(2, 0, " " + c.title + " ", "tone-bright sec-label");
    buf.put(W - 3 - G.width(b.state[1]), 0, " " + b.state[1] + " ", b.state[2] + " pill");
    ls.forEach(function (parts, i) {
      var x = 2;
      parts.forEach(function (pt) { x = buf.put(x, i + 1, pt[0], pt[1] || "", { t: pt[2] || null }, W - 2 - x); });
    });
    HG.attr(c.el, "data-state", b.state[0]);
    G.paint(c.el, buf, c.st);
  }

  /* a sentence with the numbers set apart: parts are strings or [text] for a
     value. Wrapped to the box: a value never breaks, and punctuation stays
     with the word it touches ("35 °C," and "(“trapping”" move together). */
  function sentence(parts, inner) {
    var units = [], cur = null, gap = false;
    parts.forEach(function (p) {
      var bright = Array.isArray(p), t = String(bright ? p[0] : p), cls = bright ? "tone-bright r-val" : "tone-text r-text";
      var toks = bright ? [t] : t.split(/(\s+)/);
      toks.forEach(function (w) {
        if (!w) return;
        if (/^\s+$/.test(w)) { gap = true; return; }
        if (cur && !gap) cur.push([w, cls]);
        else { cur = [[w, cls]]; units.push(cur); }
        gap = false;
      });
    });
    var out = [], line = [], used = 0;
    units.forEach(function (u) {
      var w = u.reduce(function (a, t) { return a + G.width(t[0]); }, 0);
      if (used && used + 1 + w > inner) { out.push(line); line = []; used = 0; }
      if (used) { line.push([" ", ""]); used++; }
      u.forEach(function (t) { line.push([G.clip(t[0], inner), t[1]]); });
      used += Math.min(w, inner);
    });
    if (line.length) out.push(line);
    return out;
  }
  /* [█████░░░░░] */
  function gaugeBar(n, frac, tone) {
    var k = Math.round(HG.clamp(frac, 0, 1) * n);
    return [["[", "tone-dim"], [G.rep("█", k), tone], [G.rep("░", n - k), "tone-faint"], ["]", "tone-dim"]];
  }
  function tagged(parts, attrs) { var t = G.tag(attrs); return parts.map(function (p) { return [p[0], p[1], t]; }); }

  var RENDER = {
    battery: function (s, inner) {
      var calm = L(s, "batteryCalm", 35), ease = L(s, "batteryEase", 37), pause = L(s, "batteryPause", 40);
      var text = sentence(["When the battery reaches ", [ease + " °C"], ", the guard moves busy project work to the efficiency cores. At ",
        [pause + " °C"], " it pauses that work. Once the battery is back under ", [calm + " °C"], ", everything resumes. ",
        "A command you type into a terminal is only slowed, never paused, but the heavy programs it starts can be paused; start it with ",
        ["heat run"], " to have the whole job paused cleanly."], inner);
      var b = num(s.sensors.battery), gw = Math.min(30, inner - 26);
      if (b === null) return { text: text, inner: inner, state: ["off", "no battery", "tone-dim"],
        gauge: [tagged(gaugeBar(gw, 0, "tone-dim").concat([[" no battery", "tone-dim"]]), { "data-gauge": "", "data-value": "" })],
        read: "This Mac has no battery, so the guard goes by the chip and macOS instead." };
      var st = b >= pause ? ["hot", "pausing", "tone-red"] : b >= ease ? ["warm", "slowing", "tone-amber"] : b >= calm ? ["warm", "warm", "tone-amber"] : ["ok", "calm", "tone-green"];
      var to = b < ease ? [ease, "slow"] : b < pause ? [pause, "pause"] : null;
      var g = gaugeBar(gw, to ? (b - 25) / (to[0] - 25) : 1, st[2]);
      g.push([" " + (Math.round(b * 10) / 10) + (to ? " of " + to[0] + " °C to " + to[1] : " °C, over the pause mark"), "tone-text"]);
      var tr = num(s.sensors.trend), eta = num(s.sensors.etaMinutes);
      var dist = b < ease ? (ease - b).toFixed(1) + " °C below the slow mark" : b < pause ? (pause - b).toFixed(1) + " °C below the pause mark" : "over the pause mark";
      var trend = tr === null ? "" : tr >= 0.3 ? ", warming " + tr.toFixed(1) + " °C per 10 min" : tr <= -0.3 ? ", cooling " + Math.abs(tr).toFixed(1) + " °C per 10 min" : ", steady";
      return { text: text, inner: inner, state: st, gauge: [tagged(g, { "data-gauge": "", "data-value": String(Math.round(b * 10) / 10), "data-tone": st[0] })],
        read: "Now " + fmt.temp(b) + ", " + dist + trend + (eta !== null ? "; " + ease + " °C in about " + Math.round(eta) + " min" : "") + "." };
    },

    /* the guard's early warning: near the calm mark, warming steadily, and on
       course to reach the slow mark soon */
    warning: function (s, inner) {
      var WARN_SLOPE = 0.5, WARN_ETA = 15;
      var calm = L(s, "batteryCalm", 35), ease = L(s, "batteryEase", 37);
      var text = sentence(["Before anything is slowed, the guard warns you when the battery is over ", [(calm - 2) + " °C"],
        ", warming by ", [WARN_SLOPE + " °C"], " or more every 10 minutes, and on course to reach ", [ease + " °C"], " within ", [WARN_ETA + " min"], "."], inner);
      var b = num(s.sensors.battery), tr = num(s.sensors.trend), eta = num(s.sensors.etaMinutes), gw = Math.min(30, inner - 34);
      if (b === null) return { text: text, inner: inner, state: ["off", "no battery", "tone-dim"], gauge: [tagged(gaugeBar(gw, 0, "tone-dim"), { "data-gauge": "", "data-value": "" })], read: "No battery, so no early warning." };
      if (tr === null) return { text: text, inner: inner, state: ["ok", "measuring", "tone-dim"], gauge: [tagged(gaugeBar(gw, 0, "tone-dim").concat([[" measuring…", "tone-dim"]]), { "data-gauge": "", "data-value": "" })], read: "The trend needs a few minutes of readings." };
      var on = s.guard.warnings.length > 0 || (b >= calm - 2 && tr >= WARN_SLOPE && eta !== null && eta <= WARN_ETA);
      var g = gaugeBar(gw, tr / WARN_SLOPE, on ? "tone-amber" : "tone-green");
      g.push([" " + (tr >= 0 ? "+" : "−") + Math.abs(tr).toFixed(1) + " of +" + WARN_SLOPE + " °C/10 min to warn", "tone-text"]);
      return { text: text, inner: inner, state: on ? ["warm", "warning", "tone-amber"] : ["ok", "quiet", "tone-green"],
        gauge: [tagged(g, { "data-gauge": "", "data-value": String(Math.round(HG.clamp(tr, -2, 2) * 10) / 10) })],
        read: on ? cap(s.guard.warnings[0] || "battery warming " + tr.toFixed(1) + " °C per 10 min, " + ease + " °C in about " + Math.round(eta) + " min") + "." :
          "Now " + fmt.temp(b) + (tr >= 0.3 ? ", warming " : tr <= -0.3 ? ", cooling " : ", steady at ") + Math.abs(tr).toFixed(1) + " °C per 10 min. No warning." };
    },

    chip: function (s, inner) {
      var calm = L(s, "chipCalm", 95), ease = L(s, "chipEase", 105);
      var text = sentence(["If the chip reaches ", [ease + " °C"], ", the guard moves project work to the efficiency cores. It lets go once the chip is under ",
        [calm + " °C"], ". A busy chip runs hot for a while without harm, so this one only catches long, heavy spells."], inner);
      var v = num(s.sensors.chip), gw = Math.min(30, inner - 26);
      if (v === null) return { text: text, inner: inner, state: ["off", "no reading", "tone-dim"], gauge: [tagged(gaugeBar(gw, 0, "tone-dim"), { "data-gauge": "", "data-value": "" })], read: "No chip temperature in this reading." };
      var st = v >= ease ? ["hot", "slowing", "tone-red"] : v >= calm ? ["warm", "warm", "tone-amber"] : ["ok", "fine", "tone-green"];
      var g = gaugeBar(gw, (v - 30) / (ease - 30), st[2]);
      g.push([" " + (Math.round(v * 10) / 10) + (v < ease ? " of " + ease + " °C to slow" : " °C, over the slow mark"), "tone-text"]);
      return { text: text, inner: inner, state: st, gauge: [tagged(g, { "data-gauge": "", "data-value": String(Math.round(v * 10) / 10) })],
        read: "Now " + fmt.temp(v) + (v < calm ? ", " + Math.round(ease - v) + " °C below the slow mark." : v < ease ? ", over the calm mark." : ", over the slow mark.") };
    },

    pressure: function (s, inner) {
      var pp = Math.round(L(s, "pressurePause", 3));
      var name = (PRESSURE[pp] || ["level " + pp])[0];
      var chipMin = Math.round(L(s, "pressureChipMin", 85)), calm = L(s, "batteryCalm", 35);
      /* macOS has said "trapping" with nothing hot, so its word alone pauses nothing */
      var text = sentence(["If macOS says it is throttling the Mac hard (", ["“" + name + "”"], " or worse) on two checks in a row, the guard pauses project work, as long as something is really hot: the chip at ",
        [chipMin + " °C"], " or more, or the battery at ", [calm + " °C"], "."], inner);
      var pr = num(s.sensors.pressure), g = [];
      PRESSURE.forEach(function (p, i) {
        var now = pr !== null && i === pr, lim = i >= pp;
        if (i) g.push([" › ", "tone-faint"]);
        g.push([now ? "[" + p[0] + "]" : p[0], now ? (lim ? "tone-red" : i >= 2 ? "tone-amber" : "tone-green") : lim ? "tone-red dimmed" : "tone-dim"]);
      });
      var gauge = [tagged(g, { "data-gauge": "", "data-value": pr === null ? "" : String(pr) })];
      if (pr === null) return { text: text, inner: inner, state: ["off", "no reading", "tone-dim"], gauge: gauge, read: "macOS didn't report a throttling level in this reading." };
      var st = pr >= pp ? ["hot", "pausing", "tone-red"] : pr >= 2 ? ["warm", "trimming", "tone-amber"] : ["ok", "fine", "tone-green"];
      var nm = PRESSURE[pr] || ["level " + pr, ""];
      return { text: text, inner: inner, state: st, gauge: gauge,
        read: "Now “" + nm[0] + "”" + (nm[1] ? ": " + nm[1] : "") + (pr < pp ? ", " + (pp - pr) + (pp - pr === 1 ? " step" : " steps") + " below the pause level." : ".") };
    },

    cpu: function (s, inner) {
      var min = L(s, "minCPUPercent", 25), MAX = 200;
      var text = sentence(["Only processes using at least ", [min + "%"], " of one core count as busy. Quieter ones are left alone, even inside your project folders."], inner);
      /* every process over 0.5% as a tick on 0–200%, the threshold marked */
      var gw = Math.min(48, inner - 12), cells = [];
      for (var i = 0; i < gw; i++) cells.push(0);
      s.processes.forEach(function (p) {
        if (p.cpu < 0.5) return;
        var c = Math.min(gw - 1, Math.floor(Math.min(p.cpu, MAX) / MAX * gw));
        cells[c] = Math.max(cells[c], p.cpu >= min ? 2 : 1);
      });
      var tc = Math.min(gw - 1, Math.floor(min / MAX * gw));
      var busy = s.processes.filter(function (p) { return p.cpu >= min; });
      var g = [["0 ", "tone-dim"], ["▕", "tone-dim"]];
      cells.forEach(function (v, i) {
        g.push(i === tc ? ["┃", "tone-amber"] : v === 2 ? ["│", "tone-green"] : v === 1 ? ["·", "tone-olive"] : [" ", ""]);
      });
      g.push(["▏", "tone-dim"], [" " + MAX + "%+", "tone-dim"]);
      var ax = [[G.rep(" ", 3 + tc - Math.floor(String(min).length / 2)), ""], [min + "% busy", "tone-amber"]];
      return { text: text, inner: inner, state: ["ok", busy.length + " busy", busy.length ? "tone-green" : "tone-dim"],
        gauge: [tagged(g, { "data-gauge": "", "data-value": String(busy.length) }), ax],
        read: busy.length ? "Busy now: " + busy.slice(0, 4).map(function (p) { return p.name + " " + fmt.pct(p.cpu); }).join(", ") + (busy.length > 4 ? " and " + (busy.length - 4) + " more" : "") + "."
          : "Nothing is over " + min + "% right now." };
    },

    roots: function (s, inner) {
      var rs = s.limits.roots;
      var parts = ["The guard only acts on work inside your project folders: "];
      if (!rs.length) parts.push(["no folders set"]);
      rs.forEach(function (r, i) { if (i) parts.push(i === rs.length - 1 ? " and " : ", "); parts.push([r]); });
      parts.push(". Anything busy elsewhere is reported here but never touched.");
      var text = sentence(parts, inner);
      var min = L(s, "minCPUPercent", 25), total = 0, stats = rs.map(function () { return { n: 0, busy: 0, w: 0 }; }), other = { n: 0, busy: 0, w: 0 };
      s.processes.forEach(function (p) {
        total += p.watts;
        var i = -1;
        for (var k = 0; k < rs.length; k++) if (under(p.folder, rs[k])) { i = k; break; }
        var st = i >= 0 ? stats[i] : other;
        st.n++; st.w += p.watts; if (p.cpu >= min) st.busy++;
      });
      var nw = Math.min(16, Math.max(10, Math.floor(inner * 0.28))), bw = Math.max(6, Math.min(12, inner - nw - 34));
      function line(name, st, tone) {
        var k = Math.round((total > 0 ? st.w / total : 0) * bw);
        return [[G.pad(name, nw), tone], [" "], [G.rep("█", k), tone === "tone-dim" ? "tone-olive" : "tone-green"], [G.rep("░", bw - k), "tone-faint"],
          [" " + fmt.watts(st.w) + " · " + st.n + (st.n === 1 ? " process" : " processes") + (st.busy ? " · " + st.busy + " busy" : ""), "tone-dim"]];
      }
      var gauge = rs.slice(0, 4).map(function (r, i) { return line(r, stats[i], "tone-text"); }).concat([line("elsewhere", other, "tone-dim")]);
      gauge[0] = tagged(gauge[0], { "data-gauge": "", "data-value": String(rs.length) });
      var inside = stats.reduce(function (a, b) { return a + b.w; }, 0);
      return { text: text, inner: inner, state: rs.length ? ["ok", rs.length + (rs.length === 1 ? " folder" : " folders"), "tone-green"] : ["off", "0 folders", "tone-dim"],
        gauge: gauge, read: total > 0 ? Math.round(inside / total * 100) + "% of your processes' power is inside these folders right now." : "" };
    },

    protected: function (s, inner) {
      var text = sentence(["The guard never touches shells, terminals, itself, the programs you mark as protected, or the tool servers they start (and what those start); ",
        "commands they run through a shell are project work as usual. You can add any program with ", ["never touch"], " on the Processes tab."], inner);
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
      var gauge = [], ww = Math.floor((inner - 5) * 0.5);
      Object.keys(groups).sort(function (a, b) { return groups[b].n - groups[a].n; }).slice(0, 5).forEach(function (why) {
        var g = groups[why], names = Object.keys(g.names).sort(function (a, b) { return g.names[b] - g.names[a]; });
        gauge.push([[G.padL(String(g.n), 3), "tone-pink"], ["  "], [G.pad(why, ww), "tone-text"], [" "],
          [names.slice(0, 4).map(function (x) { return x + (g.names[x] > 1 ? " ×" + g.names[x] : ""); }).join(", ") + (names.length > 4 ? ", …" : ""), "tone-dim"]]);
      });
      if (ex.length) gauge.push([[G.padL(String(ex.length), 3), "tone-pink"], ["  "], [G.pad("You asked never to touch", ww), "tone-text"], [" "], [ex.join(", "), "tone-dim"]]);
      if (!gauge.length) gauge.push([["Nothing protected is running.", "tone-dim"]]);
      gauge[0] = tagged(gauge[0], { "data-gauge": "", "data-value": String(n) });
      return { text: text, inner: inner, state: ["ok", n + " now", n ? "tone-pink" : "tone-dim"], gauge: gauge,
        read: n ? n + " of your processes are protected right now." : "" };
    },

    manual: function (s, inner) {
      var text = sentence(["Anything you pause or slow by hand stays that way until you resume it. If you resume something the guard held, it leaves that process alone until it exits."], inner);
      var mine = s.processes.filter(function (p) { return p.manual; }), exempt = s.processes.filter(function (p) { return p.exempt; });
      var gauge = [];
      mine.slice(0, 4).forEach(function (p) {
        gauge.push([[G.pad(p.status, 10), toneOf(p.status)], [p.name + " (pid " + p.pid + ")", "tone-text"], ["  until you resume it", "tone-dim"]]);
      });
      exempt.slice(0, 3).forEach(function (p) {
        gauge.push([[G.pad("left alone", 10), "tone-dim"], [p.name + " (pid " + p.pid + ")", "tone-text"], ["  until it exits", "tone-dim"]]);
      });
      if (!gauge.length) gauge.push([["You aren't holding anything.", "tone-dim"]]);
      gauge[0] = tagged(gauge[0], { "data-gauge": "", "data-value": String(mine.length) });
      return { text: text, inner: inner, state: mine.length ? ["warm", mine.length + " held by you", "tone-amber"] : ["ok", "none", "tone-dim"], gauge: gauge, read: "" };
    },

    timing: function (s, inner) {
      var g = s.guard, iv = num(g.interval) || 20;
      var text = sentence(["The guard checks every ", [iv + " s"], ". It steps up as soon as a limit is crossed and steps back down only once things are clearly cooler. Snooze stops it acting for a while (up to a day)."], inner);
      var until = num(g.snoozedUntil), now = HG.store.now();
      var snoozed = until !== null && until > now;
      var next = num(g.nextCheck), left = next === null ? null : next - now, gw = Math.min(30, inner - 22);
      var bar = [["next check ", "tone-dim"]].concat(gaugeBar(gw, !g.running || left === null ? 0 : 1 - left / iv, "tone-orange"));
      bar.push([" " + (!g.running || left === null ? "—" : left <= 0 ? "now" : Math.ceil(left) + " s"), "tone-text"]);
      var st = !g.running ? ["off", "guard off", "tone-dim"] : snoozed ? ["warm", "snoozed", "tone-amber"] : ["ok", "every " + iv + " s", "tone-green"];
      return { text: text, inner: inner, state: st,
        gauge: [tagged(bar, { "data-gauge": "", "data-value": !g.running || left === null ? "" : String(Math.max(0, Math.ceil(left))) })],
        read: !g.running ? "The guard isn't running." : snoozed ? "Snoozed until " + fmt.clock(until).slice(0, 5) + ": nothing will be slowed or paused for " + fmt.duration(until - now) + "." :
          "Last check " + fmt.ago(g.lastCheck) + "." };
    }
  };

  HG.rules = {};
  HG.tabs.register("rules", { label: "Rules", order: 30, count: null, mount: mount, unmount: unmount });
})();
