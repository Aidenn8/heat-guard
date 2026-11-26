/* ?perf=1 (or ?perf=<seconds>): measure what this page costs, then write the
   result into the window title. The budget is 6% of the main thread.
   - main: how busy the main thread was, including style, layout and paint.
     Each frame is timed from the start of the animation loop's callback until
     a message posted from it arrives, which is after the browser has styled,
     laid out and painted that frame; snapshot handling between frames is
     timed directly. The union of those intervals over the run is "busy".
     (While measuring, the loop is kept running every frame so no frame's
     rendering goes unseen; on views that don't animate this overstates a
     little.)
   - js: time inside our own code only (snapshot handling + every view, and
     the loop's callbacks).
   Also: loop frames per second, slow frames, long frames (> 50 ms, from the
   browser), and the DOM and JS heap at the end. Off unless asked for. */
(function () {
  "use strict";
  var HG = window.HG;
  var P = null;

  function pctl(list, q) {
    if (!list.length) return 0;
    var s = list.slice().sort(function (a, b) { return a - b; });
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }
  function union(iv) {
    iv.sort(function (a, b) { return a[0] - b[0]; });
    var total = 0, end = -Infinity;
    iv.forEach(function (x) {
      var s = Math.max(x[0], end);
      if (x[1] > s) total += x[1] - s;
      end = Math.max(end, x[1]);
    });
    return total;
  }

  function start(opts) {
    opts = opts || {};
    var seconds = opts.seconds || 60;
    if (P) return;
    var ch = new MessageChannel();
    P = {
      t0: performance.now(), seconds: seconds, js: { update: 0, frame: 0 }, n: { update: 0, frame: 0 },
      upd: [], frm: [], win: [], iv: [], lafN: 0, lafMs: 0, ch: ch,
      heap0: performance.memory ? performance.memory.usedJSHeapSize : null, dom0: document.getElementsByTagName("*").length
    };
    ch.port1.onmessage = function (e) {
      if (!P) return;
      var t1 = performance.now(), t0 = e.data;
      P.iv.push([t0, t1]);
      if (P.win.length < 20000) P.win.push(t1 - t0);
    };
    HG.perfFrame = function () { if (P) P.ch.port2.postMessage(performance.now()); };
    HG.perfProbe = function (kind, ms) {
      if (!P) return;
      P.js[kind] += ms; P.n[kind]++;
      if (kind === "update") { var t = performance.now(); P.iv.push([t - ms, t]); }
      var l = kind === "frame" ? P.frm : P.upd;
      if (l.length < 20000) l.push(ms);
    };
    P.keep = HG.anim.add(function () {});   /* keep every frame in view */
    try {
      P.obs = new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (e) { P.lafN++; P.lafMs += e.duration; });
      });
      P.obs.observe({ type: "long-animation-frame", buffered: false });
    } catch (e) { P.obs = null; }
    document.title = "PERF running " + seconds + " s…";
    P.timer = setTimeout(finish, seconds * 1000);
  }

  function finish() {
    if (!P) return;
    var wall = performance.now() - P.t0;
    var r = {
      seconds: Math.round(wall / 100) / 10,
      mainPct: +(union(P.iv) / wall * 100).toFixed(2),
      jsPct: +((P.js.update + P.js.frame) / wall * 100).toFixed(2),
      fps: +(P.n.frame / (wall / 1000)).toFixed(1),
      frameWindowMedianMs: +pctl(P.win, 0.5).toFixed(2), frameWindowP95Ms: +pctl(P.win, 0.95).toFixed(2),
      loopMedianMs: +pctl(P.frm, 0.5).toFixed(3), updateMedianMs: +pctl(P.upd, 0.5).toFixed(2), updateP95Ms: +pctl(P.upd, 0.95).toFixed(2),
      updates: P.n.update,
      longFrames: P.obs ? P.lafN : null, longFrameMs: P.obs ? Math.round(P.lafMs) : null,
      dom: document.getElementsByTagName("*").length, dom0: P.dom0,
      heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      heap0MB: P.heap0 !== null ? +(P.heap0 / 1048576).toFixed(1) : null,
      tab: HG.tabs.current(), drill: !!(HG.drill && HG.drill.active())
    };
    if (P.obs) P.obs.disconnect();
    P.keep();
    P.ch.port1.close();
    HG.perfProbe = null;
    HG.perfFrame = null;
    P = null;
    window.__perf = r;
    document.title = "PERF main " + r.mainPct + "% · js " + r.jsPct + "% · fps " + r.fps + " · frame p95 " + r.frameWindowP95Ms +
      " ms · update p95 " + r.updateP95Ms + " ms · long frames " + r.longFrames + " · dom " + r.dom0 + "→" + r.dom +
      " · heap " + r.heap0MB + "→" + r.heapMB + " MB · " + r.tab + (r.drill ? " (drill)" : "") + " · " + r.seconds + " s";
    if (window.console) console.log("heat perf", JSON.stringify(r));
  }

  HG.perf = { start: start, finish: finish };
})();
