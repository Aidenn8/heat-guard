import Foundation

/// Where the guard keeps its files. Everything lives outside ~/Desktop and ~/Documents
/// so the background agent never needs macOS privacy permission to run.
enum Paths {
    static let home = NSHomeDirectory()
    static let root = ProcessInfo.processInfo.environment["HEAT_HOME"] ?? home + "/.heat-guard"
    static let binDir = root + "/bin"
    static let bin = binDir + "/heat"
    static let config = root + "/config.json"
    static let state = root + "/state.json"
    static let held = root + "/held.json"
    /// Processes you resumed while the guard held them, left alone until they exit.
    static let exempt = root + "/exempt.json"
    static let jobs = root + "/jobs"
    static let log = root + "/log.csv"
    static let oldLog = root + "/log.1.csv"
    static let events = root + "/events.log"
    /// events.log before its last rotation.
    static let oldEvents = root + "/events.1.log"
    static let requests = root + "/requests"
    static let snooze = root + "/snooze-until"
    static let lock = root + "/daemon.lock"
    static let agentLabel = "local.heat-guard"
    static let agentPlist = home + "/Library/LaunchAgents/\(agentLabel).plist"
    static let link = home + "/.local/bin/heat"

    static func ensure() {
        try? FileManager.default.createDirectory(atPath: jobs, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(atPath: requests, withIntermediateDirectories: true)
    }
}

/// Limits and settings. Every field can be overridden in ~/.heat-guard/config.json;
/// the daemon re-reads that file whenever it changes, so no restart is needed.
struct Config {
    static let defaultRoots = ["~/Desktop", "~/Documents"]

    /// A busy process counts as "project work" when its working folder is inside one of these.
    var roots = Config.defaultRoots { didSet { expandedRoots = Config.resolve(roots) } }
    /// `roots` resolved once per change (not per lookup): ~ expanded, symlinks resolved, empty entries dropped.
    private(set) var expandedRoots = Config.defaultExpandedRoots
    var intervalSeconds = 20.0
    /// Share of one CPU core a process must use before the guard treats it as heavy work.
    var minCPUPercent = 25.0

    // Battery cell temperature (°C). Lithium-ion wears faster the hotter it sits;
    // Apple rates the Mac for rooms up to 35 °C.
    var batteryEase = 37.0    // move project jobs to the low-power cores
    var batteryPause = 40.0   // freeze project jobs
    var batteryCalm = 35.0    // back to normal once below this

    // Hottest chip sensor (°C). macOS throttles the chip itself near its limit, so this is
    // only a backstop for a chip pinned at the limit for a full minute.
    var chipEase = 105.0
    var chipCalm = 95.0

    /// macOS thermal pressure: 0 nominal, 1 moderate, 2 heavy, 3 trapping, 4 sleeping.
    /// "Heavy" is routine on a fanless Air; "trapping" means macOS is throttling hard.
    var pressurePause = 3
    /// macOS's word alone doesn't pause anything (it has said "trapping" with the chip at 44 °C): the chip
    /// must be at least this hot (°C), or the battery at `batteryCalm`. "Sleeping" (4) pauses on its own.
    var pressureChipMin = 85.0

    var notify = true
    /// Extra process names to leave alone, added to `builtinIgnore`.
    var ignoreNames: [String] = [] { didSet { ignoredLower = Set(ignoreNames.map { $0.lowercased() }) } }
    private var ignoredLower: Set<String> = []
    /// Protected programs (for example your coding agent): a process whose executable path or first
    /// argument contains one of these is never touched, nor are the tool servers it starts.
    var protectPaths: [String] = [] {
        didSet {
            expandedProtectPaths = Config.expandEntries(protectPaths)
            protectNeedles = zip(protectPaths.filter { !$0.isEmpty }, expandedProtectPaths).map { ($0, $1.utf8CString) }
        }
    }
    private(set) var expandedProtectPaths: [String] = []
    /// Each non-empty `protectPaths` entry with its expanded, lowercased form as a C string, for `strstr`.
    private var protectNeedles: [(entry: String, needle: ContiguousArray<CChar>)] = []
    /// Folders whose processes the guard never touches, even inside a project root.
    var ignoreFolders: [String] = [] { didSet { expandedIgnoreFolders = Config.resolve(ignoreFolders) } }
    private(set) var expandedIgnoreFolders: [String] = []

    /// Shells, by process name. A job typed into one of these in a terminal is never paused (only slowed).
    static let shells: Set<String> = ["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh",
                                      "nu", "xonsh", "pwsh", "elvish"]

    /// Names the guard never touches, whatever the config says: shells, terminals and the guard itself.
    /// Compared without regard to case. Terminal apps by the name their process has on macOS: Warp's is
    /// "stable", WezTerm's window is "wezterm-gui".
    static let builtinIgnore: Set<String> = shells.union([
        "login", "tmux", "screen", "ssh", "sshd", "mosh-server",
        "Terminal", "iTerm2", "ghostty", "kitty", "wezterm", "wezterm-gui", "wezterm-mux-server", "alacritty",
        "stable", "Hyper", "Tabby",
        "caffeinate", "heat", "Heat",
    ])

    static let builtinIgnoreLower = Set(builtinIgnore.map { $0.lowercased() })

    func isIgnoredName(_ name: String) -> Bool {
        let n = name.lowercased()
        return Config.builtinIgnoreLower.contains(n) || ignoredLower.contains(n)
    }

    /// Changes whenever config.json does: written in place, replaced, or removed (nil).
    static func stamp() -> String? {
        var st = stat()
        guard stat(Paths.config, &st) == 0 else { return nil }
        return "\(st.st_ino):\(st.st_size):\(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }

    /// What a change in the guard's folder means for config.json. `check`: it may have changed (its stamp
    /// differs from the one loaded, or the file was replaced, appeared or went away). `rewatch`: the file
    /// being watched is no longer the one at that path. The guard's own writes (state.json, held.json)
    /// change the folder too, and give neither.
    static func watchAction(current: String?, loaded: String?, watched: String?, watching: Bool) -> (check: Bool, rewatch: Bool) {
        func inode(_ stamp: String?) -> Substring? { stamp?.split(separator: ":").first }
        let rewatch = inode(current) != inode(watched) || (!watching && current != nil)
        return (current != loaded || rewatch, rewatch)
    }

    /// Never traps: a missing file gives defaults; a broken or out-of-range one gives
    /// defaults or clamped values.
    static func load() -> Config { loadChecked().0 }

    /// Like `load`, plus a plain-language warning when the file could not be used as written.
    static func loadChecked() -> (Config, warning: String?) {
        var c = Config()
        guard let data = FileManager.default.contents(atPath: Paths.config) else { return (c, nil) }
        guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return (c, "config.json is not valid JSON; using defaults")
        }
        func num(_ k: String) -> Double? {
            guard let v = (o[k] as? NSNumber)?.doubleValue, v.isFinite else { return nil }
            return v
        }
        func strings(_ k: String) -> [String]? { o[k] as? [String] }
        if let v = strings("roots") { c.roots = v }
        if let v = num("intervalSeconds") { c.intervalSeconds = clampDouble(v, 2, 300) }
        if let v = num("minCPUPercent") { c.minCPUPercent = clampDouble(v, 1, 800) }
        if let v = num("batteryEase") { c.batteryEase = clampDouble(v, 20, 60) }
        if let v = num("batteryPause") { c.batteryPause = clampDouble(v, 20, 60) }
        if let v = num("batteryCalm") { c.batteryCalm = clampDouble(v, 20, 60) }
        if let v = num("chipEase") { c.chipEase = clampDouble(v, 50, 130) }
        if let v = num("chipCalm") { c.chipCalm = clampDouble(v, 50, 130) }
        if let v = num("pressurePause") { c.pressurePause = clampInt(v, 1, 4) }
        if let v = num("pressureChipMin") { c.pressureChipMin = clampDouble(v, 50, 130) }
        if let v = o["notify"] as? Bool { c.notify = v }
        if let v = strings("ignoreNames") { c.ignoreNames = v }
        if let v = strings("protectPaths") { c.protectPaths = v }
        if let v = strings("ignoreFolders") { c.ignoreFolders = v }

        var warning: String?
        if !(c.batteryCalm < c.batteryEase && c.batteryEase <= c.batteryPause) {
            let d = Config()
            c.batteryCalm = d.batteryCalm; c.batteryEase = d.batteryEase; c.batteryPause = d.batteryPause
            warning = "battery limits must satisfy calm < ease <= pause; using the defaults for those three"
        }
        return (c, warning)
    }

    var asJSON: String {
        let o: [String: Any] = [
            "roots": roots, "intervalSeconds": intervalSeconds, "minCPUPercent": minCPUPercent,
            "batteryEase": batteryEase, "batteryPause": batteryPause, "batteryCalm": batteryCalm,
            "chipEase": chipEase, "chipCalm": chipCalm, "pressurePause": pressurePause, "pressureChipMin": pressureChipMin,
            "notify": notify, "ignoreNames": ignoreNames,
            "protectPaths": protectPaths, "ignoreFolders": ignoreFolders,
        ]
        let d = try! JSONSerialization.data(withJSONObject: o, options: [.prettyPrinted, .sortedKeys])
        return String(decoding: d, as: UTF8.self) + "\n"
    }

    /// `heat exclude NAME` (add) and `heat include NAME` (remove): edit `ignoreNames` in config.json,
    /// keeping everything else in the file, and replace the file whole. A file that isn't valid JSON is
    /// left alone. Returns whether it worked and a sentence to show.
    static func editIgnoreNames(_ name: String, add: Bool) -> (ok: Bool, message: String) {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !n.isEmpty, !n.contains("\n") else { return (false, "Give the process name, as `heat snapshot` shows it.") }
        var o: [String: Any] = [:]
        if let data = FileManager.default.contents(atPath: Paths.config) {
            guard let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return (false, "\(tilde(Paths.config)) is not valid JSON, so it was left as it is; fix it first.")
            }
            o = parsed
        }
        if o["ignoreNames"] != nil && !(o["ignoreNames"] is [String]) {
            return (false, "ignoreNames in \(tilde(Paths.config)) is not a list of names, so it was left as it is.")
        }
        var names = o["ignoreNames"] as? [String] ?? []
        let lower = n.lowercased()
        let listed = names.contains { $0.lowercased() == lower }
        if builtinIgnoreLower.contains(lower) {
            return add ? (true, "\(n) is always left alone (shells, terminals and the guard itself are never touched).")
                       : (false, "\(n) is always left alone (shells, terminals and the guard itself), so it can't be included.")
        }
        if add {
            if listed { return (true, "\(n) is already on the list of names the guard leaves alone.") }
            names.append(n)
        } else {
            if !listed { return (true, "\(n) isn't on the list of names the guard leaves alone.") }
            names.removeAll { $0.lowercased() == lower }
        }
        o["ignoreNames"] = names
        Paths.ensure()
        guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.prettyPrinted, .sortedKeys]),
              (try? (d + Data("\n".utf8)).write(to: URL(fileURLWithPath: Paths.config), options: .atomic)) != nil else {
            return (false, "Couldn't write \(tilde(Paths.config)).")
        }
        return add ? (true, "The guard now leaves processes named \(n) alone (undo with `heat include \(n)`).")
                   : (true, "The guard may slow or pause processes named \(n) again when they are busy project work.")
    }

    private static let defaultExpandedRoots = resolve(defaultRoots)

    /// Entries with ~ expanded; empty ones dropped (an empty entry would match everything).
    static func expandEntries(_ entries: [String]) -> [String] {
        entries.filter { !$0.isEmpty }.map { ($0 as NSString).expandingTildeInPath.lowercased() }
    }

    /// Folders with ~ expanded and symlinks resolved with realpath(3) (the kernel reports a process's
    /// folder as /private/var/..., never /var/...). Falls back to the expanded path if it can't resolve.
    static func resolve(_ folders: [String]) -> [String] {
        folders.filter { !$0.isEmpty }.map { r -> String in
            var p = (r as NSString).expandingTildeInPath
            if let rp = realpath(p, nil) { p = String(cString: rp); free(rp) }
            return p.count > 1 && p.hasSuffix("/") ? String(p.dropLast()) : p
        }
    }

    private static func under(_ path: String, _ folders: [String]) -> Bool {
        folders.contains { path == $0 || path.hasPrefix($0 == "/" ? "/" : $0 + "/") }
    }

    func inRoots(_ path: String) -> Bool { Config.under(path, expandedRoots) }
    func inIgnoredFolder(_ path: String) -> Bool { Config.under(path, expandedIgnoreFolders) }

    /// The `protectPaths` entry found in this executable path or first argument, if any, whatever the case.
    /// Asked of every process at every check, so it is a plain byte search (`strstr`) of lowercased C
    /// strings rather than Foundation's `contains`, which costs several times more.
    func protectedPath(exe: String?, argv0: String?) -> String? {
        guard !protectNeedles.isEmpty else { return nil }
        let hay = [exe, argv0].compactMap { $0?.lowercased() }
        guard !hay.isEmpty else { return nil }
        for (entry, needle) in protectNeedles where needle.count > 1 {   // more than the closing NUL
            let found = needle.withUnsafeBufferPointer { n in
                hay.contains { $0.withCString { strstr($0, n.baseAddress!) != nil } }
            }
            if found { return entry }
        }
        return nil
    }
}

/// The launchd agent that runs the guard at every login.
enum LaunchAgent {
    /// Restarted only if it crashes. Standard scheduling, not Background: Background keeps a process on
    /// the slowed efficiency cores exactly when the Mac is busy, so requests took 5 to 21 s to be answered,
    /// and the guard needs only ~30 ms every 20 s. Its disk access stays low priority. No `caffeinate`:
    /// the guard never keeps the Mac awake.
    /// Every path is XML-escaped, so a home folder or HEAT_HOME with `&` or `<` in its name still gives a
    /// valid file.
    static func plist(bin: String = Paths.bin, root: String = Paths.root) -> String {
        """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>Label</key><string>\(xml(Paths.agentLabel))</string>
          <key>ProgramArguments</key><array><string>\(xml(bin))</string><string>daemon</string></array>
          <key>EnvironmentVariables</key><dict><key>HEAT_HOME</key><string>\(xml(root))</string></dict>
          <key>RunAtLoad</key><true/>
          <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
          <key>ThrottleInterval</key><integer>30</integer>
          <key>ProcessType</key><string>Standard</string>
          <key>LowPriorityIO</key><true/>
          <key>StandardErrorPath</key><string>\(xml(root + "/daemon.err"))</string>
        </dict>
        </plist>

        """
    }

    /// Text made safe inside an XML element: & < > " ' as entities (& first, so nothing is escaped twice).
    static func xml(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&apos;")
    }
}
