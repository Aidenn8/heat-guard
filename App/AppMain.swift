import AppKit
import WebKit

/// How the app was asked to run.
enum Mode {
    /// The normal window.
    case window
    /// Render off-screen, save a PNG, quit.
    case snapshot(Shot)
    /// Run the whole live pipeline off-screen for a while and print what the app itself cost.
    case measure(seconds: Double, hidden: Bool, focused: Bool, size: NSSize, tab: String?, demo: Bool)
    /// Render off-screen for a while and save it as a video (MP4) or an animated GIF, then quit.
    case record(Clip)

    struct Shot {
        var path: String
        var tab: String?
        var drill: Double?
        var size = NSSize(width: 1440, height: 900)
        var wait = 3.0
        /// Commands sent through the page as if clicked (`HG.send`), after the first reading.
        var sends: [Any] = []
        var dumpText = false
        /// The page is told the window is focused (animating), as when you're working in it.
        var focused = false
        /// The page plays its own simulator: nothing of this Mac is read or shown.
        var demo = false
        /// The PNG's width in pixels (its height keeps the window's shape); default: the window's own pixels.
        var width: Double?
    }

    struct Clip {
        var path: String
        var format: Recorder.Format
        var seconds: Double
        var fps: Double
        /// The window's size in points; an MP4 is this size in pixels.
        var size = NSSize(width: 1440, height: 900)
        /// A GIF's width in pixels (its height keeps the window's shape).
        var width = 960.0
        var tab: String?
        /// Start the drill at this second when the clip starts, its clock running `drillSpeed` times as fast.
        var drill: Double?
        var drillSpeed = 1.0
        /// Seconds between the first reading and the start of the clip.
        var wait = 2.0
        var demo = false

        /// The clip's size in pixels.
        var pixels: (width: Int, height: Int) {
            guard format == .gif else { return (Int(size.width), Int(size.height)) }
            return (Int(width), Int((width * size.height / size.width).rounded()))
        }
    }

    static let usage = """
    usage: Heat                                   open the window
           Heat --snapshot OUT.png [--tab flow|processes|history|rules|log] [--drill SECONDS]
                [--size 1440x900] [--width PX] [--wait SECONDS] [--send JSON]... [--dump-text] [--focused]
                [--demo]                          render off-screen, save a PNG and quit
           Heat --record OUT.mp4 --seconds S [--fps 30] [--size 1440x900] [--tab NAME]
                [--drill START] [--drill-speed X] [--wait SECONDS] [--demo]
                                                  render off-screen (focused) and save an H.264 video
           Heat --gif OUT.gif --seconds S [--fps 12] [--width 960] [--size 1440x900] [--tab NAME]
                [--drill START] [--drill-speed X] [--wait SECONDS] [--demo]
                                                  the same, saved as an animated GIF that loops forever
                                                  (at most 60 s)
           Heat --measure SECONDS [--focused | --hidden] [--tab NAME] [--size WxH] [--demo]
                                                  run off-screen and print what the app itself costs
                                                  (default: visible behind other windows, not focused)
           Heat --make-icon OUT.iconset           write the app icon

    --demo: the page plays its built-in simulator (made-up sample data) instead of reading this Mac.
    --drill START: play the 75-second pretend hot spell from START seconds (EASE at 20 s, PAUSE at 40 s).
    """

    static func parse(_ args: [String]) -> Mode? {
        var it = args.makeIterator()
        var snapPath: String?, measure: Double?, clip: (path: String, format: Recorder.Format)?
        var hidden = false, focused = false, demo = false, dumpText = false
        var tab: String?, size: NSSize?, drill: Double?, drillSpeed: Double?, wait: Double?
        var seconds: Double?, fps: Double?, width: Double?
        var sends: [Any] = []
        var options = 0
        func number(_ s: String?) -> Double? { s.flatMap(Double.init).flatMap { $0.isFinite && $0 >= 0 ? $0 : nil } }
        while let a = it.next() {
            switch a {
            case "--snapshot": guard let p = it.next() else { return nil }; snapPath = p
            case "--record": guard let p = it.next() else { return nil }; clip = (p, .mp4)
            case "--gif": guard let p = it.next() else { return nil }; clip = (p, .gif)
            case "--measure": guard let s = number(it.next()), s >= 1 else { return nil }; measure = s
            case "--tab":
                guard let t = it.next(), !t.isEmpty, t.allSatisfy({ $0.isLetter && $0.isASCII }) else { return nil }
                tab = t.lowercased()
            case "--drill": guard let d = number(it.next()), d < 75 else { return nil }; drill = d
            case "--drill-speed": guard let x = number(it.next()), x >= 0.25, x <= 20 else { return nil }; drillSpeed = x
            case "--wait": guard let w = number(it.next()), w <= 600 else { return nil }; wait = w
            case "--seconds": guard let s = number(it.next()), s > 0, s <= 600 else { return nil }; seconds = s
            case "--fps": guard let f = number(it.next()), f >= 1, f <= 60 else { return nil }; fps = f
            case "--width": guard let w = number(it.next()), w >= 16, w <= 8000 else { return nil }; width = w.rounded()
            case "--size":
                let parts = it.next()?.lowercased().split(separator: "x").compactMap { Double($0) } ?? []
                guard parts.count == 2, (320...8000).contains(parts[0]), (240...8000).contains(parts[1]) else { return nil }
                size = NSSize(width: parts[0].rounded(), height: parts[1].rounded())
            case "--send":
                guard let s = it.next(), let o = try? JSONSerialization.jsonObject(with: Data(s.utf8)), o is [String: Any] else { return nil }
                sends.append(o)
            case "--dump-text": dumpText = true
            case "--hidden": hidden = true
            case "--focused": focused = true
            case "--demo": demo = true
            default:
                // Arguments macOS or a debugger may add: "-psn_…" alone, "-NS…"/"-Apple…" with a value.
                if a.hasPrefix("-psn_") { continue }
                if a.hasPrefix("-NS") || a.hasPrefix("-Apple") { _ = it.next(); continue }
                return nil
            }
            options += 1
        }
        guard [snapPath != nil, measure != nil, clip != nil].filter({ $0 }).count <= 1 else { return nil }
        if let snapPath {
            guard !hidden, seconds == nil, fps == nil, drillSpeed == nil else { return nil }
            var s = Shot(path: snapPath)
            if let size { s.size = size }
            if let wait { s.wait = wait }
            (s.tab, s.drill, s.sends, s.dumpText, s.focused, s.demo, s.width) = (tab, drill, sends, dumpText, focused, demo, width)
            return .snapshot(s)
        }
        if let clip {
            // A clip is always focused: the page animates only while its window has focus.
            guard let seconds, !hidden, sends.isEmpty, !dumpText, clip.format == .gif || width == nil else { return nil }
            // A GIF is put together in memory at the end (about 5 MB a frame), so it is kept short.
            guard clip.format == .mp4 || seconds <= 60 else { return nil }
            var c = Clip(path: clip.path, format: clip.format, seconds: seconds, fps: fps ?? (clip.format == .gif ? 12 : 30))
            if let size { c.size = size }
            if let width { c.width = width }
            if let wait { c.wait = wait }
            (c.tab, c.drill, c.drillSpeed, c.demo) = (tab, drill, drillSpeed ?? 1, demo)
            return .record(c)
        }
        if let measure {
            guard !(hidden && focused), drill == nil, sends.isEmpty, !dumpText, seconds == nil, fps == nil, width == nil,
                  drillSpeed == nil, wait == nil else { return nil }
            return .measure(seconds: measure, hidden: hidden, focused: focused, size: size ?? NSSize(width: 1440, height: 900),
                            tab: tab, demo: demo)
        }
        return options == 0 ? .window : nil
    }
}

@main
enum HeatMain {
    static func main() {
        setvbuf(stdout, nil, _IOLBF, 0)
        let args = Array(CommandLine.arguments.dropFirst())
        if args.first == "--make-icon" {
            guard args.count == 2 else { eprint(Mode.usage); exit(2) }
            exit(Icon.writeIconset(to: args[1]) ? 0 : 1)
        }
        if args.contains("--help") || args.contains("-h") { print(Mode.usage); exit(0) }
        guard let mode = Mode.parse(args) else { eprint(Mode.usage); exit(2) }
        let app = NSApplication.shared
        if case .window = mode {} else { app.setActivationPolicy(.accessory) }   // no Dock icon, no menu bar
        let delegate = AppDelegate(mode: mode)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}

/// A window that may sit beyond every display: AppKit normally pulls a titled window back on screen.
final class OffscreenWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let mode: Mode
    private var window: NSWindow!
    private var bridge: WebBridge!
    private var activity: NSObjectProtocol?
    /// The console's header height: the window buttons are centred in it.
    private static let headerHeight: CGFloat = 48
    private static let buttonLeft: CGFloat = 16
    private static let background = NSColor(srgbRed: 9 / 255, green: 12 / 255, blue: 10 / 255, alpha: 1)

    init(mode: Mode) { self.mode = mode }

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        switch mode {
        case .window:
            buildMenu()
            openWindow()
        case .snapshot(let s):
            runSnapshot(s)
        case .measure(let seconds, let hidden, let focused, let size, let tab, let demo):
            runMeasure(seconds: seconds, hidden: hidden, focused: focused, size: size, tab: tab, demo: demo)
        case .record(let c):
            runRecord(c)
        }
    }

    /// The window quits the app when closed (the app runs only while you look at it). The off-screen
    /// modes quit by themselves when done.
    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool {
        if case .window = mode { return true }
        return false
    }

    // MARK: the window

    private static var uiDir: URL {
        // Absolute: started by a relative path, the bundle's URLs are relative to the working folder.
        if let r = Bundle.main.resourceURL?.appendingPathComponent("ui").absoluteURL.standardizedFileURL,
           FileManager.default.fileExists(atPath: r.appendingPathComponent("index.html").path) { return r }
        // Run from a build folder without a bundle: the repo's ui/ next to it.
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        return exe.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("ui")
    }

    private func makeWindow(_ cls: NSWindow.Type, frame: NSRect) -> NSWindow {
        let w = cls.init(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                         backing: .buffered, defer: false)
        w.title = "Heat"
        w.titleVisibility = .hidden
        w.titlebarAppearsTransparent = true
        w.appearance = NSAppearance(named: .darkAqua)
        w.backgroundColor = AppDelegate.background
        w.contentMinSize = NSSize(width: 1100, height: 700)
        w.tabbingMode = .disallowed
        w.isRestorable = false
        w.isReleasedWhenClosed = false
        w.delegate = self
        return w
    }

    /// Room the page leaves on the left of its header for the window buttons.
    private var chromeInset: CGFloat { AppDelegate.buttonLeft + 3 * 14 + 2 * 6 + 16 }

    /// In demo mode (pictures and clips for sharing) the header keeps no room for the window buttons: the
    /// picture is of the page alone, where that room would show as an empty gap.
    private func makeBridge(query: [URLQueryItem] = [], demo: Bool = false) -> WebBridge {
        let b = WebBridge(uiDir: AppDelegate.uiDir, query: query, chromeInset: demo ? 0 : chromeInset, demo: demo)
        b.onWindowCommand = { [weak self] what in self?.windowCommand(what) }
        if ProcessInfo.processInfo.environment["HEAT_DEBUG"] != nil { b.log = AppDelegate.debug }
        return b
    }

    private func openWindow() {
        window = makeWindow(NSWindow.self, frame: NSRect(x: 0, y: 0, width: 1440, height: 900))
        bridge = makeBridge()
        window.contentView = bridge.webView
        if !window.setFrameUsingName("Heat") { window.center() }
        window.setFrameAutosaveName("Heat")
        placeWindowButtons()
        NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window,
                                               queue: .main) { [weak self] _ in
            guard let self else { return }
            self.bridge.setVisible(self.window.occlusionState.contains(.visible))
        }
        bridge.load()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(bridge.webView)
        if #available(macOS 14, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        // Don't count on a first occlusion or key notification arriving: start from the window's state
        // now (and again on the next turn of the run loop, once activation has settled).
        syncWindowState()
        DispatchQueue.main.async { [weak self] in self?.syncWindowState() }
    }

    /// Tell the bridge (and through it the page) whether the window can be seen and is the key window.
    private func syncWindowState() {
        guard case .window = mode, let window, let bridge else { return }
        bridge.setVisible(window.occlusionState.contains(.visible))
        bridge.setFocused(window.isKeyWindow && NSApp.isActive)
    }

    /// Centre the close / minimise / zoom buttons in the page's 48-point header (AppKit puts them in a
    /// 28-point title bar). The title bar stays click-through, so the header's own controls still work.
    private func placeWindowButtons() {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        let kinds: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        guard let close = window.standardWindowButton(.closeButton), let bar = close.superview?.superview else { return }
        let h = AppDelegate.headerHeight
        var f = bar.frame
        f.size.height = h
        f.origin.y = window.frame.height - h
        bar.frame = f
        for (i, kind) in kinds.enumerated() {
            guard let b = window.standardWindowButton(kind) else { continue }
            b.setFrameOrigin(NSPoint(x: AppDelegate.buttonLeft + CGFloat(i) * (b.frame.width + 6), y: (h - b.frame.height) / 2))
        }
    }

    func windowDidResize(_ n: Notification) { placeWindowButtons() }
    func windowDidEndLiveResize(_ n: Notification) { placeWindowButtons() }
    func windowDidBecomeKey(_ n: Notification) { placeWindowButtons(); syncWindowState() }
    func windowDidResignKey(_ n: Notification) { placeWindowButtons(); syncWindowState() }
    func applicationDidBecomeActive(_ n: Notification) { syncWindowState() }
    func applicationDidResignActive(_ n: Notification) { syncWindowState() }
    func windowWillEnterFullScreen(_ n: Notification) {
        bridge?.evaluate("document.documentElement.classList.add('in-fullscreen');0")
    }
    func windowDidExitFullScreen(_ n: Notification) {
        bridge?.evaluate("document.documentElement.classList.remove('in-fullscreen');0")
        placeWindowButtons()
    }

    /// The header's empty space acts as a title bar.
    private func windowCommand(_ what: String) {
        switch what {
        case "drag": bridge.webView.armDrag()
        case "double":
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window.performMiniaturize(nil)
            case "None": break
            default: window.performZoom(nil)
            }
        default: break
        }
    }

    private func buildMenu() {
        let main = NSMenu()
        func item(_ title: String, _ action: Selector?, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            return i
        }
        func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
            let m = NSMenu(title: title)
            items.forEach(m.addItem)
            let holder = NSMenuItem()
            holder.submenu = m
            main.addItem(holder)
            return m
        }
        _ = menu("Heat", [
            item("About Heat", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
            .separator(),
            item("Hide Heat", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("Show All", #selector(NSApplication.unhideAllApplications(_:)), ""),
            .separator(),
            item("Quit Heat", #selector(NSApplication.terminate(_:)), "q"),
        ])
        _ = menu("Edit", [
            item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        let reload = item("Reload Page", #selector(reloadPage(_:)), "r")
        reload.target = self
        _ = menu("View", [reload, item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
        let windows = menu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:)), ""),
            .separator(),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.mainMenu = main
        NSApp.windowsMenu = windows
    }

    @objc private func reloadPage(_ sender: Any?) { bridge?.reload() }

    // MARK: off-screen modes

    /// A window of `size` placed well beyond every display, so nothing ever appears on screen.
    /// Refuses (and quits) rather than order in a window that would overlap any display.
    private func openOffscreen(size: NSSize, query: [URLQueryItem], focused: Bool, demo: Bool) {
        // Nothing of this app is on screen, so macOS would nap it (timers delayed by minutes); these modes
        // must run on time like a visible window does.
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled],
                                                         reason: "rendering the console off-screen")
        let all = NSScreen.screens.reduce(NSRect.zero) { $0.union($1.frame) }
        let frame = NSRect(x: all.maxX + 20_000, y: all.maxY + 20_000, width: size.width, height: size.height)
        window = makeWindow(OffscreenWindow.self, frame: frame)
        window.setFrame(frame, display: false)
        window.isExcludedFromWindowsMenu = true
        window.collectionBehavior = [.transient, .ignoresCycle, .fullScreenNone]
        window.animationBehavior = .none
        window.hidesOnDeactivate = false
        bridge = makeBridge(query: query, demo: demo)
        bridge.allowOpen = false
        if bridge.log == nil { bridge.log = AppDelegate.debug }
        window.contentView = bridge.webView
        placeWindowButtons()
        guard !AppDelegate.onAnyScreen(window.frame) else { AppDelegate.fail("refusing to show a window on screen", 3) }
        window.orderFrontRegardless()
        guard !AppDelegate.onAnyScreen(window.frame) else { window.orderOut(nil); AppDelegate.fail("the window landed on screen; stopped", 4) }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil,
                                               queue: .main) { [weak self] _ in
            guard let w = self?.window, AppDelegate.onAnyScreen(w.frame) else { return }
            w.orderOut(nil)
            AppDelegate.fail("a display moved under the off-screen window; stopped", 4)
        }
        bridge.forceVisible()
        bridge.setFocused(focused)
        bridge.load()
    }

    private static func onAnyScreen(_ r: NSRect) -> Bool { NSScreen.screens.contains { $0.frame.intersects(r) } }

    private static func fail(_ why: String, _ code: Int32 = 1) -> Never {
        eprint("Heat: " + why)
        exit(code)
    }

    private static let started = Date()
    private static func debug(_ s: String) {
        eprint(String(format: "[%6.2f] ", Date().timeIntervalSince(started)) + s)
    }

    private func runSnapshot(_ s: Mode.Shot) {
        var q: [URLQueryItem] = []
        if let t = s.tab { q.append(URLQueryItem(name: "tab", value: t)) }
        if let d = s.drill { q.append(URLQueryItem(name: "drill", value: String(d))) }
        openOffscreen(size: s.size, query: q, focused: s.focused, demo: s.demo)
        DispatchQueue.main.asyncAfter(deadline: .now() + 30 + s.wait) { AppDelegate.fail("no reading reached the page in time") }
        bridge.whenReading { [weak self] in
            guard let self else { return }
            for o in s.sends {
                guard let d = try? JSONSerialization.data(withJSONObject: o), let json = String(data: d, encoding: .utf8) else { continue }
                self.bridge.evaluate("HG.send(" + WebBridge.scriptSafe(json) + ");0")
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + s.wait) { self.capture(s) }
        }
    }

    private func capture(_ s: Mode.Shot) {
        let conf = WKSnapshotConfiguration()
        conf.afterScreenUpdates = true
        if let w = s.width { conf.snapshotWidth = NSNumber(value: w / (window.backingScaleFactor)) }
        bridge.webView.takeSnapshot(with: conf) { [weak self] image, error in
            guard let self else { return }
            guard let image, let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
                  Icon.writePNG(cg, to: s.path) else {
                AppDelegate.fail("couldn't take the snapshot: \(error?.localizedDescription ?? "no image")")
            }
            print("wrote \(s.path) (\(cg.width)×\(cg.height))")
            guard s.dumpText else { exit(0) }
            self.bridge.evaluate("(document.getElementById('app') || document.body).innerText") { text in
                print(text as? String ?? "")
                exit(0)
            }
        }
    }

    private func runMeasure(seconds: Double, hidden: Bool, focused: Bool, size: NSSize, tab: String?, demo: Bool) {
        openOffscreen(size: size, query: tab.map { [URLQueryItem(name: "tab", value: $0)] } ?? [], focused: focused, demo: demo)
        var shown = false
        if demo { bridge.whenReading { shown = true } }
        let warmup = 6.0
        var seen: [(cpu: Double, watts: Double)] = []
        var measuring = false
        bridge.onPush = { cpu, watts in
            if measuring, let cpu, let watts { seen.append((cpu, watts)) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + warmup) { [self] in
            guard bridge.pushes > 0 || shown else { AppDelegate.fail("no reading reached the page during the warm-up") }
            if hidden {
                // As when minimised: the window leaves the screen, sampling stops, the page stops animating.
                bridge.setVisible(false)
                window.orderOut(nil)
            }
            let meter = CostMeter(bridge.selfUsage)
            measuring = true
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [self] in
                measuring = false
                let r = meter.finish(bridge.selfUsage)
                let cpu = r.parts.reduce(0) { $0 + $1.cpu }, watts = r.parts.reduce(0) { $0 + $1.watts }
                print(String(format: "measured %.1f s with the window %@%@", r.seconds,
                             hidden ? "hidden (as when minimised)" :
                             focused ? "focused (off-screen, page forced visible and told it has focus)" :
                             "visible but not focused (off-screen, page forced visible)",
                             demo ? ", playing its simulator (--demo)" : ""))
                print("this app's processes: \(bridge.selfUsage.method)")
                func line(_ label: String, _ cpu: Double, _ w: Double) -> String {
                    "  " + label.padding(toLength: max(label.count, 40), withPad: " ", startingAt: 0)
                        + String(format: "%6.2f%% of a core  %6.3f W", cpu, w)
                }
                for p in r.parts { print(line("\(p.name) (pid \(p.pid))", p.cpu, p.watts)) }
                if !r.gone.isEmpty { print("  exited meanwhile (not counted): " + r.gone.joined(separator: ", ")) }
                print(line("total", cpu, watts) + (hidden ? "   (budget while hidden: 0.01 W)" :
                    focused ? "   (budget while focused: 0.15 W)" : "   (budget while visible, not focused: 0.1 W)"))
                if !seen.isEmpty {
                    let c = seen.map(\.cpu).reduce(0, +) / Double(seen.count), w = seen.map(\.watts).reduce(0, +) / Double(seen.count)
                    print(String(format: "the window's own reading (\"this window\"), mean of %d: %.2f%% of a core, %.3f W", seen.count, c, w))
                }
                exit(0)
            }
        }
    }

    private var recorder: Recorder?

    /// `--record` / `--gif`: the page, focused and animating, recorded for `c.seconds` once it shows a
    /// reading (and `c.wait` more seconds); with `--drill` the drill starts as the clip starts.
    private func runRecord(_ c: Mode.Clip) {
        var q: [URLQueryItem] = []
        if let t = c.tab { q.append(URLQueryItem(name: "tab", value: t)) }
        openOffscreen(size: c.size, query: q, focused: true, demo: c.demo)
        var started = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 30 + c.wait) {
            if !started { AppDelegate.fail("no reading reached the page in time") }
        }
        bridge.whenReading { [weak self] in
            DispatchQueue.main.asyncAfter(deadline: .now() + c.wait) {
                guard let self else { return }
                started = true
                guard let at = c.drill else { self.record(c); return }
                self.bridge.evaluate(AppDelegate.drillScript(at: at, speed: c.drillSpeed)) { ok in
                    guard ok as? Bool == true else { AppDelegate.fail("the page couldn't start the drill") }
                    self.record(c)
                }
            }
        }
    }

    private func record(_ c: Mode.Clip) {
        let px = c.pixels
        let r = Recorder(path: c.path, format: c.format, seconds: c.seconds, fps: c.fps, width: px.width, height: px.height)
        recorder = r
        DispatchQueue.main.asyncAfter(deadline: .now() + c.seconds + 120) { AppDelegate.fail("the clip wasn't written in time") }
        r.start(bridge.webView) { result in
            switch result {
            case .success(let w):
                print(String(format: "wrote %@ (%d×%d, %d frames at %g fps, %.1f s; %d pictures taken)",
                             c.path, w.width, w.height, w.frames, c.fps, w.seconds, w.captures))
                exit(0)
            case .failure(let e):
                AppDelegate.fail(e.why)
            }
        }
    }

    /// Start the page's drill at second `at`, its clock running `speed` times as fast as real time
    /// (a clip of the whole story can then be short). Sped up, the last reading is replayed `speed` times
    /// a second, so the story still moves one drill second per step, as in the real drill. Evaluates to
    /// true once it runs.
    static func drillScript(at: Double, speed: Double) -> String {
        """
        (function () {
          if (!window.HG || !HG.drill) return false;
          var at = \(at), speed = \(speed), t0 = performance.now();
          HG.drill.start({ at: at, clock: function () { return at + (performance.now() - t0) / 1000 * speed; } });
          if (speed > 1) {
            var replay = setInterval(function () {
              if (HG.drill.active()) HG.store.reapply(); else clearInterval(replay);
            }, 1000 / speed);
          }
          return HG.drill.active();
        })();
        """
    }
}
