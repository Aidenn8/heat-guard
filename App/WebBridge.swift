import AppKit
import WebKit

/// The web view that hosts the console page, and everything between it and the Mac: while the window
/// can be seen it samples every process, builds the snapshot and hands it to the page as
/// `window.heat.update(...)` (once a second while the window is in front, every 3 s while it sits
/// behind other windows, never while it is hidden); it answers the page's commands (pause, slow,
/// resume, snooze, exclude, include, history, open) by asking the guard, editing the settings, or
/// opening Finder.
final class WebBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    let webView: HeatWebView
    let uiDir: URL
    private let query: [URLQueryItem]
    /// Demo mode (`--demo`, for public pictures): the page plays its own simulator. Nothing of this Mac is
    /// sampled or sent, and the page's commands never reach the app (so never the guard or the settings).
    let demo: Bool

    /// Sampling runs here, off the main thread, at utility priority (efficiency cores when it can).
    private let queue = DispatchQueue(label: "heat.sample", qos: .utility)
    /// Commands that touch files, in the order they were given.
    private let work = DispatchQueue(label: "heat.commands", qos: .userInitiated)
    /// Waiting for the guard's answer to a request (up to 3 s each), so the waits never hold up `work`.
    private let waits = DispatchQueue(label: "heat.answers", qos: .utility, attributes: .concurrent)
    private var timer: DispatchSourceTimer?

    /// Seconds between readings while the window is in front, and while it is visible behind other
    /// windows (the guard itself only checks every 20 s, so nothing it does is missed).
    static let focusedEvery = 1.0
    static let unfocusedEvery = 3.0
    /// After a command from the page, readings come once a second for this long, so its effect shows.
    static let afterCommand = 5.0

    // Owned by `queue`.
    private let sampler = Sampler()
    let selfUsage = SelfUsage()
    private var cfg = Config.load()
    private var cfgStamp = Config.stamp()
    /// Notes from the app itself (a request the guard couldn't take), shown in the log beside the guard's events.
    private var notes: [[String: Any]] = []
    /// The main thread's `focused`, and until when readings stay fast after a command.
    private var focusedQ = false
    private var fastUntil = 0.0
    private var lastPush = 0.0
    private var lastSelf: [pid_t] = []
    /// The running timer as `queue` sees it, and the interval it is set to.
    private var timerQ: DispatchSourceTimer?
    private var interval = 0.0

    /// The latest history request not yet answered (bursts of them are answered once); any thread.
    private let historyLock = NSLock()
    private var historyHours: Double?

    // Owned by the main thread.
    private(set) var loaded = false
    private(set) var visible = false
    /// The window is the key window (you're working in it): the page animates and readings come once a second.
    private(set) var focused = false
    private(set) var pushes = 0
    /// Page reloads after its process ended in a row, for the back-off.
    private var crashes = 0
    private var lastCrash = 0.0
    /// Finder and the settings editor are never opened from the off-screen modes.
    var allowOpen = true
    /// Called on the main thread after each snapshot reaches the page, with its "self" figures.
    var onPush: ((_ appCPU: Double?, _ appWatts: Double?) -> Void)?
    var onWindowCommand: ((String) -> Void)?
    var log: ((String) -> Void)?
    /// Log how long each part of a tick takes (HEAT_DEBUG=timing).
    var timing = ProcessInfo.processInfo.environment["HEAT_DEBUG"] == "timing"

    init(uiDir: URL, query: [URLQueryItem] = [], chromeInset: CGFloat, demo: Bool = false) {
        self.uiDir = uiDir.absoluteURL.standardizedFileURL
        self.query = query
        self.demo = demo
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()        // nothing written under ~/Library for a local page
        config.mediaTypesRequiringUserActionForPlayback = .all
        let ucc = WKUserContentController()
        config.userContentController = ucc
        webView = HeatWebView(frame: .zero, configuration: config)
        super.init()

        sampler.maxGap = 5         // after the window was hidden, start over rather than average the gap
        sampler.readingEvery = 5   // temperatures cost ~18 ms a read; processes are read every second

        let proxy = WeakHandler(self)
        // Without the "heat" channel the page finds no app to talk to, and starts its simulator.
        if !demo { ucc.add(proxy, name: "heat") }
        ucc.add(proxy, name: "heatWindow")
        ucc.addUserScript(WKUserScript(source: WebBridge.chromeScript(inset: chromeInset),
                                       injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        // The window's own dark background shows until the page paints (no white flash).
        _ = WebBridge.setFlag(webView, "_setDrawsBackground:", false) || WebBridge.setFlag(webView, "setDrawsBackground:", false)
        webView.underPageBackgroundColor = NSColor(srgbRed: 9 / 255, green: 12 / 255, blue: 10 / 255, alpha: 1)
        if #available(macOS 13.3, *) { webView.isInspectable = ProcessInfo.processInfo.environment["HEAT_INSPECT"] != nil }
    }

    func load() {
        var c = URLComponents(url: uiDir.appendingPathComponent("index.html"), resolvingAgainstBaseURL: true)!
        if !query.isEmpty { c.queryItems = query }
        let page = c.url ?? uiDir.appendingPathComponent("index.html")
        log?("loading \(page.absoluteString)")
        webView.loadFileURL(page, allowingReadAccessTo: uiDir)
        log?("load started")
    }

    func reload() { load() }

    /// Calls `f` (on the main thread) once the page shows a reading: one sent by the app, or in demo mode
    /// one from the page's own simulator.
    func whenReading(_ f: @escaping () -> Void) {
        if demo {
            evaluate("!!(window.HG && HG.store && HG.store.get());") { [weak self] shown in
                if shown as? Bool == true { f(); return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self?.whenReading(f) }
            }
            return
        }
        let before = onPush
        var called = false
        onPush = { [weak self] cpu, watts in
            before?(cpu, watts)
            guard !called else { return }
            called = true
            self?.onPush = before
            f()
        }
    }

    // MARK: visibility

    /// Sampling and the page's animation run only while the window can be seen.
    func setVisible(_ v: Bool) {
        guard v != visible else { return }
        visible = v
        if v && !demo { startTimer() } else { stopTimer() }
        if loaded { evaluate("window.heat.visibility(\(v ? "true" : "false"));0") }
        log?("visible: \(v)")
    }

    /// The page animates only while the window is focused, and readings come once a second; behind
    /// other windows the picture holds still and readings come every 3 s.
    func setFocused(_ f: Bool) {
        guard f != focused else { return }
        focused = f
        queue.async { [weak self] in
            self?.focusedQ = f
            self?.retime(soon: f)
        }
        if loaded { evaluate("window.heat && window.heat.focus && window.heat.focus(\(f ? "true" : "false"));0") }
        log?("focused: \(f)")
    }

    /// The page's view of the window, as sent after each load: visible, and focused.
    private var stateScript: String {
        "window.heat && (window.heat.visibility(\(visible ? "true" : "false")), " +
        "window.heat.focus && window.heat.focus(\(focused ? "true" : "false")));0"
    }

    /// While the window can be seen, a timer brings a reading every second (focused, or just after a
    /// command) or every 3 s (behind other windows). The first comes a second after the window appears.
    private func startTimer() {
        stopTimer()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
        t.setEventHandler { [weak self] in self?.tick() }
        queue.async { [weak self] in
            guard let self else { return }
            self.timerQ = t
            self.interval = WebBridge.focusedEvery
            self.lastPush = 0
            _ = self.sampler.sample()                          // the baseline the first rates are measured from
        }
        t.resume()
        timer = t
    }

    /// Set the timer to the interval the window's state calls for (on `queue`). `soon`: the window just
    /// came to the front or a command arrived, so the next reading comes within a second.
    private func retime(soon: Bool) {
        guard let t = timerQ else { return }
        let fast = focusedQ || Double(Procs.monotonicNs()) / 1e9 < fastUntil
        let every = fast ? WebBridge.focusedEvery : WebBridge.unfocusedEvery
        guard every != interval else { return }
        interval = every
        // Behind other windows the wake-ups may drift a little, so macOS can group them with others.
        t.schedule(deadline: .now() + (soon ? min(every, 1) : every), repeating: every,
                   leeway: .milliseconds(every > 1 ? 300 : 100))
    }

    /// Is a reading due at `now` (on `queue`)? Once a second while focused or just after a command,
    /// else every `unfocusedEvery` seconds; the first after the window appears always comes at once.
    static func due(now: Double, last: Double, focused: Bool, fastUntil: Double) -> Bool {
        if last == 0 || focused || now < fastUntil { return true }
        return now - last >= unfocusedEvery - 0.5
    }

    private func stopTimer() {
        timer?.cancel()
        timer = nil
        queue.async { [weak self] in self?.timerQ = nil }
    }

    // MARK: the snapshot, every 1 or 3 s (on `queue`)

    private func tick() {
        let wall = Procs.monotonicNs()
        let nowS = Double(wall) / 1e9
        defer { retime(soon: false) }                          // back to every 3 s once a command's second is over
        guard WebBridge.due(now: nowS, last: lastPush, focused: focusedQ, fastUntil: fastUntil) else { return }
        lastPush = nowS
        let t0 = Procs.monotonicNs()
        let s = sampler.sample()
        guard !s.rates.isEmpty else { return }   // a first sample has no rates yet: nothing true to show
        let t1 = Procs.monotonicNs()
        let stamp = Config.stamp()
        if stamp != cfgStamp { (cfg, cfgStamp) = (Config.load(), stamp) }
        let pids = selfUsage.pids(in: s.procs)
        let mine = SelfUsage.total(pids, s.rates)
        let gs = GuardState.load(), ev = events(now: s.t)
        let t2 = Procs.monotonicNs()
        var snap = Snapshot.make(sample: s, guardState: gs, cfg: cfg, events: ev, selfUsage: mine, selfPids: pids)
        // Which processes are this window (the app first), so the page can show them as one source.
        let own = [selfUsage.me] + pids.subtracting([selfUsage.me]).sorted()
        if var me = snap["self"] as? [String: Any] {
            me["pids"] = own.map { Int($0) }
            snap["self"] = me
        }
        if own != lastSelf {
            lastSelf = own
            log?("this window: \(own.count) processes (" + own.map { s.procs[$0]?.name ?? "pid \($0)" }.joined(separator: ", ") + ")")
        }
        let t3 = Procs.monotonicNs()
        guard let json = Snapshot.json(snap) else { return }
        if let log, timing {
            let t4 = Procs.monotonicNs()
            func ms(_ a: UInt64, _ b: UInt64) -> String { String(format: "%.1f", Double(b &- a) / 1e6) }
            log("tick: sample \(ms(t0, t1)) ms, state \(ms(t1, t2)), snapshot \(ms(t2, t3)), json \(ms(t3, t4)) (\(json.utf8.count / 1024) KB, \(s.procs.count) processes)")
        }
        let js = "window.heat.update(" + WebBridge.scriptSafe(json) + ");0"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.visible, self.loaded else { return }
            self.evaluate(js)
            self.pushes += 1
            self.onPush?(mine?.appCPU, mine?.appWatts)
        }
    }

    /// The guard's last events with the app's own notes merged in by time.
    private func events(now: Double) -> [[String: Any]] {
        let guardEvents = Events.tail(Snapshot.maxEvents)
        notes.removeAll { (($0["t"] as? Double) ?? 0) < now - 600 }
        guard !notes.isEmpty else { return guardEvents }
        let merged = (guardEvents + notes).enumerated().sorted { a, b in
            let (ta, tb) = ((a.element["t"] as? Double) ?? 0, (b.element["t"] as? Double) ?? 0)
            return ta != tb ? ta < tb : a.offset < b.offset
        }
        return merged.suffix(Snapshot.maxEvents).map(\.element)
    }

    private func note(_ text: String) {
        let e: [String: Any] = ["t": Date().timeIntervalSince1970, "text": text, "kind": Events.kind(text)]
        log?("note: \(text)")
        queue.async { [weak self] in
            guard let self else { return }
            self.notes.append(e)
            if self.notes.count > 20 { self.notes.removeFirst(self.notes.count - 20) }
        }
    }

    // MARK: page → app

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "heatWindow" {
            if let what = message.body as? String { onWindowCommand?(what) }
            return
        }
        guard message.name == "heat", let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        log?("command: \(cmd)")
        if cmd != "history" && cmd != "drill" {
            // Show what the command did within a second, even with the window behind others.
            let until = Double(Procs.monotonicNs()) / 1e9 + WebBridge.afterCommand
            queue.async { [weak self] in
                self?.fastUntil = until
                self?.retime(soon: true)
            }
        }
        switch cmd {
        case "pause", "slow", "resume":
            guard let pid = WebBridge.pid(body["pid"]) else { return }
            let started = body["started"]
            work.async { [weak self] in self?.request(cmd, pid, started: started) }
        case "snooze":
            // The same steps as `heat snooze`: write the snooze file, then wake the guard so it acts now.
            guard let m = (body["minutes"] as? NSNumber)?.doubleValue, m.isFinite, m >= 0 else { return }
            work.async { Snooze.set(minutes: min(m, Snooze.maxMinutes)); Requests.wake() }
        case "exclude", "include":
            // The same edit as `heat exclude|include NAME`.
            guard let name = body["name"] as? String, !name.isEmpty, name.count <= 256 else { return }
            work.async { [weak self] in
                let r = Config.editIgnoreNames(name, add: cmd == "exclude")
                self?.note(r.ok ? r.message : "warning: " + r.message)
                if r.ok { Requests.wake() }
            }
        case "history":
            guard let h = (body["hours"] as? NSNumber)?.doubleValue, h.isFinite, h > 0 else { return }
            // Only the latest of a burst is answered (the page shows the range it asked for last).
            historyLock.lock()
            let queued = historyHours != nil
            historyHours = h
            historyLock.unlock()
            if !queued { work.async { [weak self] in self?.answerLatestHistory() } }
        case "open":
            open(body["what"] as? String)
        default:
            break   // "drill" is played by the page alone; anything else is ignored
        }
    }

    /// pause / slow / resume through the guard's request queue, as `heat pause|slow|resume PID` does.
    /// `started` is the start time (seconds since 1970) the page showed for that pid: if the pid now
    /// belongs to another process (the one you saw ended and its number was reused), nothing is sent.
    /// The guard logs what it did (or why it refused) in events.log, which reaches the page within a
    /// second; the app adds a note only when the request couldn't be delivered or wasn't answered.
    /// Sending is quick and in order (on `work`); the wait for the answer happens on `waits`.
    private func request(_ action: String, _ pid: pid_t, started: Any?) {
        guard let p = Procs.get(pid) else {
            note("warning: couldn't \(action) pid \(pid): it is no longer running")
            return
        }
        guard WebBridge.sameStart(p.start, started) else {
            note("warning: couldn't \(action) pid \(pid): the process you saw there has ended, and the number now belongs to \(p.name)")
            return
        }
        let who = "\(p.name) (pid \(pid))"
        guard Requests.liveGuard(quiet: true) != nil else {
            note("warning: couldn't \(action) \(who): the guard isn't running, or is an older version that can't take requests")
            return
        }
        guard let id = Requests.send(action, pid: pid, start: p.start) else {
            note("warning: couldn't \(action) \(who): it may have exited")
            return
        }
        waits.async { [weak self] in
            if Requests.outcome(id, timeout: 3) == nil {
                self?.note("asked the guard to \(action) \(who); it will act at its next check")
            }
        }
    }

    private func answerLatestHistory() {
        historyLock.lock()
        let h = historyHours
        historyHours = nil
        historyLock.unlock()
        if let h { answerHistory(hours: h) }
    }

    private func answerHistory(hours: Double) {
        let now = Date().timeIntervalSince1970
        let rows = History.load(hours: hours, now: now)
        let events = History.events(since: now - clampDouble(hours, 1.0 / 60, 24 * 366) * 3600)
        guard let json = Snapshot.json(["hours": hours, "rows": rows, "events": events]) else { return }
        log?("history \(hours) h: \(rows.count) rows, \(events.count) events, \(json.utf8.count) bytes")
        let js = "window.heat.history(" + WebBridge.scriptSafe(json) + ");0"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.loaded else { return }
            self.evaluate(js)
        }
    }

    private func open(_ what: String?) {
        guard allowOpen else { log?("open \(what ?? "?") (skipped off-screen)"); return }
        let fm = FileManager.default, ws = NSWorkspace.shared
        switch what {
        case "config":
            let url = URL(fileURLWithPath: Paths.config)
            guard fm.fileExists(atPath: url.path) else {
                note("there is no settings file yet (\(tilde(Paths.config))); the guard is using its defaults")
                return
            }
            if ws.urlForApplication(toOpen: url) != nil { ws.open(url) }
            else if let editor = ws.urlForApplication(withBundleIdentifier: "com.apple.TextEdit") {
                ws.open([url], withApplicationAt: editor, configuration: NSWorkspace.OpenConfiguration())
            }
        case "logs":
            let files = [Paths.log, Paths.events].filter { fm.fileExists(atPath: $0) }.map { URL(fileURLWithPath: $0) }
            if !files.isEmpty { ws.activateFileViewerSelecting(files) }
            else if fm.fileExists(atPath: Paths.root) { ws.open(URL(fileURLWithPath: Paths.root, isDirectory: true)) }
            else { note("no logs yet: the guard hasn't run on this Mac (\(tilde(Paths.root)))") }
        default:
            break
        }
    }

    // MARK: navigation: only the bundled page

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        evaluate(stateScript)
        log?("page loaded")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        log?("navigation to \(url?.absoluteString ?? "?")")
        let inside = WebBridge.isInside(url, uiDir)
        if !inside { log?("blocked navigation to \(url?.absoluteString ?? "?")") }
        decisionHandler(inside ? .allow : .cancel)
    }

    /// A file inside the bundled page folder (not a sibling whose name merely starts the same).
    static func isInside(_ url: URL?, _ dir: URL) -> Bool {
        guard let url, url.isFileURL else { return false }
        let base = dir.standardizedFileURL.path
        return url.standardizedFileURL.path.hasPrefix(base.hasSuffix("/") ? base : base + "/")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log?("page failed to load: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        log?("page failed: \(error.localizedDescription)")
    }

    /// The page's process ended (a crash, or macOS reclaiming memory): load the page again, waiting
    /// longer each time it keeps happening (1 s, 2 s, 4 s … 30 s) so a page that always crashes can't spin.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        let now = Date().timeIntervalSince1970
        if now - lastCrash > 120 { crashes = 0 }       // two calm minutes: start the back-off over
        let delay = WebBridge.reloadDelay(after: crashes)
        crashes += 1
        lastCrash = now
        log?("page process ended; reloading in \(Int(delay)) s")
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, !self.loaded else { return }
            self.load()
        }
    }

    /// Seconds to wait before reloading after `crashes` earlier ends in a row.
    static func reloadDelay(after crashes: Int) -> Double { min(30, pow(2, Double(min(max(crashes, 0), 5)))) }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    // MARK: helpers

    func evaluate(_ js: String, done: ((Any?) -> Void)? = nil) {
        webView.evaluateJavaScript(js) { [weak self] result, error in
            if let error { self?.log?("script error: \(error.localizedDescription)") }
            done?(result)
        }
    }

    /// The off-screen modes (--snapshot, --measure): a window placed beyond every display counts as covered,
    /// and WebKit would treat the page as hidden; this makes it render and animate as if on screen.
    func forceVisible() {
        if !WebBridge.setFlag(webView, "_setWindowOcclusionDetectionEnabled:", false) {
            log?("this macOS can't render the page off-screen as visible; the page will report itself hidden")
        }
        setVisible(true)
    }

    /// Call a WebKit setter that takes a BOOL, only if this macOS has it (private, so checked first).
    static func setFlag(_ obj: NSObject, _ name: String, _ value: Bool) -> Bool {
        let sel = NSSelectorFromString(name)
        guard obj.responds(to: sel) else { return false }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(obj.method(for: sel), to: Setter.self)(obj, sel, value)
        return true
    }

    /// JSON text is a JavaScript expression, except that older engines reject the two Unicode line
    /// separators inside strings; escape those. (The text always comes from JSONSerialization.)
    static func scriptSafe(_ json: String) -> String {
        guard json.contains("\u{2028}") || json.contains("\u{2029}") else { return json }
        return json.replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    /// The page's start time for a process (whole seconds since 1970, as the snapshot gives it) is the
    /// one this process has now (`start`, microseconds), allowing for the rounding to seconds. A missing
    /// or malformed one never matches: then nobody can say which process was meant.
    static func sameStart(_ start: UInt64, _ shown: Any?) -> Bool {
        guard let n = shown as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return false }
        let s = n.doubleValue
        guard s.isFinite, s > 0 else { return false }
        return abs(Double(start) / 1e6 - s) <= 1
    }

    /// A pid from the page: a whole number above 1 that fits pid_t.
    static func pid(_ v: Any?) -> pid_t? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        guard d.isFinite, d == d.rounded(), d > 1, d <= Double(Int32.max) else { return nil }
        return pid_t(d)
    }

    /// Small additions for the native window, kept out of the page itself: room on the left of the header
    /// for the window buttons (none when `inset` is 0: the header keeps the page's own margin), and dragging
    /// or double-clicking the header's empty space like a title bar.
    static func chromeScript(inset: CGFloat) -> String {
        let left = Int(inset.rounded())
        let room = left > 0 ? "html.in-app:not(.in-fullscreen) #app.hg-app > header.top { padding-left: \(left)px; }" : ""
        return """
        (function () {
          var root = document.documentElement;
          root.classList.add("in-app");
          var st = document.createElement("style");
          st.textContent = "\(room)";
          (document.head || root).appendChild(st);
          var post = function (m) { window.webkit.messageHandlers.heatWindow.postMessage(m); };
          var empty = function (e) {
            var t = e.target;
            return t && t.closest && t.closest("header.top") &&
              !t.closest("button, a, input, select, textarea, label, summary, [role], [tabindex], [contenteditable], .menu");
          };
          document.addEventListener("mousedown", function (e) { if (e.button === 0 && empty(e)) post("drag"); }, true);
          document.addEventListener("dblclick", function (e) { if (e.button === 0 && empty(e)) post("double"); }, true);
        })();
        """
    }
}

/// A WKWebView that can move its window while the page's header is dragged (the page tells it, on
/// mouse-down, that the press landed on empty header space).
final class HeatWebView: WKWebView {
    private var from: (mouse: NSPoint, origin: NSPoint)?
    private var armed = false

    /// The page said this press is on empty header space.
    func armDrag() { if from != nil { armed = true } }

    override func mouseDown(with event: NSEvent) {
        armed = false
        from = window.map { (NSEvent.mouseLocation, $0.frame.origin) }
        super.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        super.mouseDragged(with: event)
        guard armed, let from, let window, !window.styleMask.contains(.fullScreen) else { return }
        let p = NSEvent.mouseLocation
        window.setFrameOrigin(NSPoint(x: from.origin.x + p.x - from.mouse.x, y: from.origin.y + p.y - from.mouse.y))
    }

    override func mouseUp(with event: NSEvent) {
        super.mouseUp(with: event)
        armed = false
        from = nil
    }
}

/// WKUserContentController keeps its handlers alive; this keeps it from keeping the bridge alive.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { target = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}
