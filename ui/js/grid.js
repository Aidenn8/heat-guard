/* The character grid: every view is text on one monospace grid.
   - HG.grid.measure(): the size of one character cell (a hidden probe), and
     which of our drawing glyphs this font draws at exactly one cell; any that
     it doesn't get a plain stand-in (so the columns still line up).
   - HG.grid.Buf: a rows × columns buffer of cells. Views write text into it
     with a class (colour), an optional group (a clickable element around a
     stretch of cells) and an optional animation id.
   - HG.grid.paint(): turns a buffer into lines of spans, rebuilding only the
     lines that changed. Text only ever goes in through textContent.
   Untrusted text (process names, commands, folders, events) is fitted to the
   cells: control and direction-changing characters are dropped, and anything
   outside the plain set is locked into its own cell (two for wide ones), so a
   name in another script can't push the columns out of line. */
(function () {
  "use strict";
  var HG = window.HG;
  var G = (HG.grid = { cw: 8, ch: 16, measured: false, sub: Object.create(null), subAny: false });

  /* the glyphs we draw with, and a plain stand-in for each */
  var GLYPHS = {
    "─": "-", "│": "|", "┌": "+", "┐": "+", "└": "+", "┘": "+", "├": "+", "┤": "+", "┬": "+", "┴": "+", "┼": "+",
    "═": "=", "╞": "+", "╡": "+", "╤": "+", "╧": "+", "╪": "+", "┄": "-", "┊": ":", "╳": "x",
    "█": "#", "▓": "#", "▒": "+", "░": ".", "▁": "_", "▂": "_", "▃": "=", "▄": "=", "▅": "=", "▆": "#", "▇": "#",
    "▀": "\"", "▌": "[", "▐": "]", "▏": "|", "▕": "|", "▔": "-",
    "»": ">", "›": ">", "▶": ">", "◀": "<", "▸": ">", "▴": "^", "▾": "v", "▲": "^", "▼": "v",
    "≈": "~", "●": "*", "○": "o", "·": ".", "•": "*", "×": "x", "…": "~", "°": "o",
    "■": "#", "□": ".", "┃": "|"
  };
  var PLAIN = /^[\x20-\x7e]$/;

  function probeHost() {
    var host = document.createElement("div");
    host.className = "g-probe";
    host.setAttribute("aria-hidden", "true");
    (document.body || document.documentElement).appendChild(host);
    return host;
  }

  /* measure once (and again if the font size ever changes) */
  G.measure = function () {
    var host = probeHost();
    var N = 40;
    var m = document.createElement("span");
    m.textContent = new Array(N * 5 + 1).join("M");
    host.appendChild(m);
    var keys = Object.keys(GLYPHS), spans = keys.map(function (g) {
      var s = document.createElement("span");
      s.textContent = new Array(N + 1).join(g);
      host.appendChild(document.createElement("br"));
      host.appendChild(s);
      return s;
    });
    var w = m.getBoundingClientRect().width / (N * 5);
    var lh = parseFloat(getComputedStyle(host).lineHeight);
    if (w > 2) G.cw = w;
    if (lh > 4) G.ch = lh;
    var sub = Object.create(null), any = false;
    spans.forEach(function (s, i) {
      var gw = s.getBoundingClientRect().width;
      if (Math.abs(gw - N * G.cw) > 0.6) { sub[keys[i]] = GLYPHS[keys[i]]; any = true; }
    });
    G.sub = sub;
    G.subAny = any;
    G.subRe = any ? new RegExp("[" + Object.keys(sub).join("").replace(/[\]\\^-]/g, "\\$&") + "]", "g") : null;
    host.remove();
    G.measured = true;
    var root = document.documentElement.style;
    root.setProperty("--cw", G.cw + "px");
    root.setProperty("--ch", G.ch + "px");
    return G;
  };
  G.ready = function () { if (!G.measured) G.measure(); return G; };
  /* the stand-ins, applied to text that is about to be shown */
  G.fix = function (s) { return G.subAny ? s.replace(G.subRe, function (c) { return G.sub[c]; }) : s; };
  /* how many whole columns / rows fit in a size in px */
  G.cols = function (px) { G.ready(); return Math.max(0, Math.floor((px + 0.01) / G.cw)); };
  G.rows = function (px) { G.ready(); return Math.max(0, Math.floor((px + 0.01) / G.ch)); };

  /* size a view's grid to its slot: whole cells, with the header's side
     margin, centred; returns {C, R} */
  G.MARGIN = 12;
  G.place = function (root, host, fullHeight) {
    G.ready();
    var W = root.clientWidth - 2 * G.MARGIN, H = root.clientHeight;
    var C = G.cols(W), R = G.rows(H);
    host.style.left = G.MARGIN + Math.floor((W - C * G.cw) / 2) + "px";
    host.style.top = Math.floor((H - R * G.ch) / 2) + "px";
    host.style.width = C * G.cw + "px";
    if (fullHeight) host.style.height = R * G.ch + "px";
    return { C: C, R: R };
  };

  /* ---------- fitting text to cells ---------- */
  function wide(cp) {
    return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x20000 && cp <= 0x3fffd);
  }
  function zero(cp) {
    return (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xad || (cp >= 0xe0000 && cp <= 0xe007f);
  }
  function mark(cp) {
    return (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe20 && cp <= 0xfe2f);
  }
  /* text → cells: [{c: text, f: 0 plain | 1 locked | 2 wide}], continuation cells as null */
  function cells(str) {
    var out = [];
    str = str == null ? "" : String(str);
    for (var ch of str) {
      var cp = ch.codePointAt(0);
      if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) { out.push({ c: " ", f: 0 }); continue; }
      if (zero(cp)) continue;
      if (mark(cp)) {
        for (var i = out.length - 1; i >= 0; i--) if (out[i]) { out[i].c += ch; out[i].f = out[i].f || 1; break; }
        continue;
      }
      if (PLAIN.test(ch) || HG.has(GLYPHS, ch) || (cp >= 0xa0 && cp <= 0xff)) { out.push({ c: ch, f: 0 }); continue; }
      if (wide(cp)) { out.push({ c: ch, f: 2 }, null); continue; }
      out.push({ c: ch, f: 1 });
    }
    return out;
  }
  G.cells = cells;
  /* the width of a text in cells */
  G.width = function (str) { return cells(str).length; };
  /* cut to at most n cells, ending in "…" when cut */
  G.clip = function (str, n) {
    str = str == null ? "" : String(str);
    var cs = cells(str);
    if (cs.length <= n) return str;
    if (n <= 0) return "";
    var out = "", used = 0;
    for (var i = 0; i < cs.length && used < n - 1; i++) {
      if (!cs[i]) continue;
      var w = cs[i].f === 2 ? 2 : 1;
      if (used + w > n - 1) break;
      out += cs[i].c; used += w;
    }
    return out + "…";
  };
  G.pad = function (str, n) { str = G.clip(str, n); return str + new Array(Math.max(0, n - G.width(str)) + 1).join(" "); };
  G.padL = function (str, n) { str = G.clip(str, n); return new Array(Math.max(0, n - G.width(str)) + 1).join(" ") + str; };
  G.rep = function (ch, n) { return n > 0 ? new Array(n + 1).join(ch) : ""; };
  /* word-wrap to lines of at most n cells (long words are cut) */
  G.wrap = function (text, n, maxLines) {
    var words = String(text == null ? "" : text).replace(/\s+/g, " ").trim().split(" "), lines = [], cur = "";
    words.forEach(function (w) {
      if (!w) return;
      while (G.width(w) > n) {
        if (cur) { lines.push(cur); cur = ""; }
        var cs = cells(w), head = "", used = 0, k = 0;
        for (; k < cs.length && used < n; k++) if (cs[k]) { head += cs[k].c; used += cs[k].f === 2 ? 2 : 1; }
        lines.push(head);
        w = cs.slice(k).filter(Boolean).map(function (c) { return c.c; }).join("");
      }
      if (!cur) cur = w;
      else if (G.width(cur) + 1 + G.width(w) <= n) cur += " " + w;
      else { lines.push(cur); cur = w; }
    });
    if (cur) lines.push(cur);
    if (maxLines && lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      var last = lines[maxLines - 1];
      lines[maxLines - 1] = G.width(last) < n ? last + "…" : G.clip(last + "  ", n);
    }
    return lines;
  };

  /* text as nodes for a line built by hand: plain runs as text, anything
     outside the plain set locked into its cell (as Buf does) */
  G.nodes = function (text, cls) {
    var cs = cells(text), frag = document.createDocumentFragment(), run = "";
    function flush() { if (run) { frag.appendChild(document.createTextNode(G.fix(run))); run = ""; } }
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i];
      if (!c) continue;
      if (!c.f) { run += c.c; continue; }
      flush();
      var s = document.createElement("span");
      s.className = c.f === 2 ? "gx gx2" : "gx";
      s.textContent = c.c;
      frag.appendChild(s);
    }
    flush();
    if (!cls) return frag;
    var outer = document.createElement("span");
    outer.className = cls;
    outer.appendChild(frag);
    return outer;
  };

  /* ---------- the buffer ---------- */
  function Row(w) {
    this.c = new Array(w).fill(" ");
    this.k = new Array(w).fill("");
    this.g = new Array(w).fill(null);
    this.t = new Array(w).fill(null);
    this.a = new Array(w).fill(null);
    this.f = new Array(w).fill(0);
  }
  function Buf(w, h) {
    this.w = Math.max(0, w | 0);
    this.h = Math.max(0, h | 0);
    this.rows = [];
    for (var y = 0; y < this.h; y++) this.rows.push(new Row(this.w));
  }
  /* one cell; o: {g: group, t: run attributes, a: animation id} */
  Buf.prototype.set = function (x, y, ch, cls, o) {
    if (y < 0 || y >= this.h || x < 0 || x >= this.w) return;
    var r = this.rows[y];
    /* overwriting half of a wide character blanks the other half */
    if (r.f[x] === 2 && x + 1 < this.w) { r.c[x + 1] = " "; r.f[x + 1] = 0; }
    if (r.c[x] === null && x > 0) { r.c[x - 1] = " "; r.f[x - 1] = 0; }
    r.c[x] = ch; r.k[x] = cls || ""; r.f[x] = 0;
    r.g[x] = o && o.g || null; r.t[x] = o && o.t || null; r.a[x] = o && o.a || null;
  };
  /* text from x (clipped to `max` cells and to the row); returns the column after it */
  Buf.prototype.put = function (x, y, str, cls, o, max) {
    if (y < 0 || y >= this.h) return x;
    var cs = cells(str), end = Math.min(this.w, max != null ? x + max : this.w);
    for (var i = 0; i < cs.length; i++, x++) {
      var c = cs[i];
      if (x >= end) break;
      if (c === null) continue;
      if (c.f === 2 && x + 1 >= end) { this.set(x, y, " ", cls, o); x++; break; }
      if (x < 0) { if (c.f === 2) i++, x++; continue; }
      this.set(x, y, c.c, cls, o);
      var r = this.rows[y];
      r.f[x] = c.f;
      if (c.f === 2) { x++; i++; if (x < this.w) { this.set(x, y, " ", cls, o); r.c[x] = null; r.f[x] = 3; } }
    }
    return x;
  };
  Buf.prototype.hline = function (x, y, n, ch, cls, o) { for (var i = 0; i < n; i++) this.set(x + i, y, ch, cls, o); };
  Buf.prototype.vline = function (x, y, n, ch, cls, o) { for (var i = 0; i < n; i++) this.set(x, y + i, ch, cls, o); };
  Buf.prototype.fill = function (x, y, w, h, ch, cls, o) { for (var j = 0; j < h; j++) this.hline(x, y + j, w, ch, cls, o); };
  Buf.prototype.get = function (x, y) { return y >= 0 && y < this.h && x >= 0 && x < this.w ? this.rows[y].c[x] : null; };
  Buf.prototype.cls = function (x, y) { return y >= 0 && y < this.h && x >= 0 && x < this.w ? this.rows[y].k[x] : null; };
  /* set the group of a stretch of cells already drawn */
  Buf.prototype.group = function (x, y, n, g) {
    if (y < 0 || y >= this.h) return;
    for (var i = Math.max(0, x); i < Math.min(this.w, x + n); i++) this.rows[y].g[i] = g;
  };
  /* a box: corners and sides; `title` is written into the top edge */
  Buf.prototype.box = function (x, y, w, h, cls, title, tcls) {
    if (w < 2 || h < 2) return;
    this.set(x, y, "┌", cls); this.hline(x + 1, y, w - 2, "─", cls); this.set(x + w - 1, y, "┐", cls);
    for (var j = 1; j < h - 1; j++) { this.set(x, y + j, "│", cls); this.set(x + w - 1, y + j, "│", cls); }
    this.set(x, y + h - 1, "└", cls); this.hline(x + 1, y + h - 1, w - 2, "─", cls); this.set(x + w - 1, y + h - 1, "┘", cls);
    if (title) { this.put(x + 2, y, " " + title + " ", tcls || cls, null, w - 4); }
  };
  /* blank a rectangle (so a box drawn over something hides it) */
  Buf.prototype.clear = function (x, y, w, h) { this.fill(x, y, w, h, " ", ""); };
  G.Buf = Buf;

  /* a group: an element around a stretch of cells. tag "span" or "button". */
  G.group = function (tag, cls, attrs) {
    var g = { tag: tag || "span", cls: cls || "", attrs: attrs || {} };
    g.key = g.tag + "|" + g.cls + "|" + JSON.stringify(g.attrs);
    return g;
  };
  /* run attributes (on the span itself), e.g. the valve's data-valve */
  G.tag = function (attrs) { return { attrs: attrs, key: JSON.stringify(attrs) }; };

  /* ---------- painting ---------- */
  function runsOf(r, w) {
    var runs = [], cur = null, sig = "";
    for (var x = 0; x < w; x++) {
      var f = r.f[x];
      if (f === 3) continue;
      var ch = r.c[x];
      if (ch === null) ch = " ";
      var lock = f === 1 || f === 2;
      if (cur && !lock && !cur.lock && cur.k === r.k[x] && cur.g === r.g[x] && cur.t === r.t[x] && cur.a === r.a[x]) {
        cur.text += ch; cur.n++;
        continue;
      }
      cur = { text: ch, k: r.k[x], g: r.g[x], t: r.t[x], a: r.a[x], lock: lock ? f : 0, n: 1 };
      runs.push(cur);
    }
    for (var i = 0; i < runs.length; i++) {
      var u = runs[i];
      sig += "\u0002" + (u.g ? u.g.key : "") + "\u0001" + u.k + "\u0001" + (u.t ? u.t.key : "") + "\u0001" + u.lock + "\u0001" +
        (u.a ? "\u0003" + u.a + ":" + u.n : u.text);
    }
    return { runs: runs, sig: sig };
  }
  function makeGroup(g) {
    var el = document.createElement(g.tag);
    if (g.tag === "button") el.type = "button";
    if (g.cls) el.className = g.cls;
    for (var k in g.attrs) {
      var v = g.attrs[k];
      if (v == null || v === false) continue;
      if (k === "disabled") { el.disabled = true; continue; }
      el.setAttribute(k, v === true ? "" : String(v));
    }
    return el;
  }
  function buildRow(el, runs, st, y) {
    el.textContent = "";
    var host = el, curG = null, anims = [];
    for (var i = 0; i < runs.length; i++) {
      var u = runs[i];
      if (u.g !== curG) {
        curG = u.g;
        host = curG ? el.appendChild(makeGroup(curG)) : el;
      }
      var text = G.fix(u.text);
      if (!u.k && !u.t && !u.a && !u.lock) { host.appendChild(document.createTextNode(text)); continue; }
      var s = document.createElement("span");
      var cls = u.k + (u.lock === 2 ? " gx gx2" : u.lock ? " gx" : "");
      if (cls) s.className = cls.trim();
      if (u.t) for (var k in u.t.attrs) s.setAttribute(k, String(u.t.attrs[k]));
      s.textContent = text;
      if (u.a) { s.setAttribute("data-anim", u.a); st.anim[u.a] = s; s.__t = text; anims.push(u.a); }
      host.appendChild(s);
    }
    st.rowAnims[y] = anims;
  }
  /* paint `buf` into `host`; `st` keeps the lines between paints. Returns
     true when any line was rebuilt. */
  G.paint = function (host, buf, st) {
    st.rows = st.rows || []; st.sig = st.sig || []; st.anim = st.anim || {}; st.rowAnims = st.rowAnims || [];
    var changed = false;
    for (var y = 0; y < buf.h; y++) {
      var el = st.rows[y];
      if (!el) {
        el = document.createElement("div");
        el.className = "gl";
        host.appendChild(el);
        st.rows[y] = el;
      }
      var rr = runsOf(buf.rows[y], buf.w);
      if (st.sig[y] === rr.sig) continue;
      /* this line's animated spans go (unless one already moved to a line painted earlier) */
      (st.rowAnims[y] || []).forEach(function (id) { if (st.anim[id] && el.contains(st.anim[id])) delete st.anim[id]; });
      st.sig[y] = rr.sig;
      buildRow(el, rr.runs, st, y);
      changed = true;
    }
    while (st.rows.length > buf.h) {
      var gone = st.rows.length - 1;
      (st.rowAnims[gone] || []).forEach(function (id) { delete st.anim[id]; });
      st.rows.pop().remove(); st.sig.pop(); st.rowAnims.pop();
      changed = true;
    }
    return changed;
  };
  /* forget everything painted (the host is emptied) */
  G.reset = function (host, st) {
    host.textContent = "";
    st.rows = []; st.sig = []; st.anim = {}; st.rowAnims = [];
  };
  /* set an animated run's text (only when it changed) */
  G.animate = function (st, id, text) {
    var s = st.anim && st.anim[id];
    if (!s) return false;
    text = G.fix(text);
    if (s.__t === text) return false;
    s.textContent = text;
    s.__t = text;
    return true;
  };
})();
