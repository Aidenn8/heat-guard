import Foundation

enum ProcStatus: String {
    case paused      // frozen by the guard or by you
    case slowed      // confined to the efficiency cores
    case watched     // busy project work: the guard will slow or pause it when the Mac gets hot
    case protected   // never touched
    case outside     // busy, but not project work
    case idle
}

/// What the guard makes of one process, and why, in one plain sentence.
struct Verdict {
    let status: ProcStatus
    let why: String
    /// The project folder it works in (or the folder of a `heat run` job), nil when it isn't project work.
    let folder: String?
    /// Whether it may be paused by hand. False for protected processes, macOS's own programs and
    /// jobs typed into an interactive terminal (pausing one of those takes the terminal away).
    let canPause: Bool
}

/// A process the guard holds (slowed or paused), as recorded in state.json.
struct HeldInfo {
    let pid: pid_t
    let start: UInt64
    var frozen: Bool
    var eased: Bool
    /// Held because you asked, not because of the heat.
    var manual: Bool

    init(pid: pid_t, start: UInt64, frozen: Bool, eased: Bool, manual: Bool) {
        (self.pid, self.start, self.frozen, self.eased, self.manual) = (pid, start, frozen, eased, manual)
    }

    init?(_ o: [String: Any]) {
        guard let pid = (o["pid"] as? NSNumber)?.int32Value, let start = (o["start"] as? NSNumber)?.uint64Value else { return nil }
        self.init(pid: pid, start: start, frozen: o["frozen"] as? Bool ?? false, eased: o["eased"] as? Bool ?? false,
                  manual: o["manual"] as? Bool ?? false)
    }

    /// Identifies one run of one process (pids get reused); the form `exempt` entries use.
    static func key(_ pid: pid_t, _ start: UInt64) -> String { "\(pid):\(start)" }
}

/// Decides, for every process in one sample, whether it is project work the guard may slow or pause.
/// Pure: it reads only the tables it is given (`Proc.exe`, `args` and `cwd` must be filled in).
///
/// Never touched (protected):
///   (a) names on the ignore list (shells, terminals, the guard, plus `ignoreNames`);
///   (b) protected programs: executable path or first argument contains a `protectPaths` entry;
///   (c) tool servers: a process started directly by a protected program, and everything below one.
///       A shell started by a protected program is a tool server only when it runs a script file;
///       a shell running a one-off command (`-c`) or reading the keyboard is not, because what runs
///       through it is ordinary project work;
///   (d) tool servers recognised by an argument: "mcp", "mcp-…", "mcp_…", "…-mcp", "@modelcontextprotocol/…",
///       or the program's own file name in that form; other paths don't count. Everything below one too;
///   (e) the heat app itself (`selfPids`);
///   (f) anything working inside an `ignoreFolders` folder.
struct Classifier {
    /// Below this much CPU a process outside the projects counts as idle.
    static let busyCPU = 5.0

    let cfg: Config
    let procs: [pid_t: Proc]
    let rates: [pid_t: Rate]
    let jobPids: Set<pid_t>
    let exempt: Set<String>
    /// Holds whose start time matches the live process (a stale entry for a reused pid is ignored).
    private let held: [pid_t: HeldInfo]
    /// Why each protected process is protected.
    private let protection: [pid_t: String]

    init(cfg: Config, procs: [pid_t: Proc], rates: [pid_t: Rate], held: [HeldInfo], jobPids: Set<pid_t>,
         exempt: Set<String>, selfPids: Set<pid_t>) {
        self.init(cfg: cfg, procs: procs, rates: rates, held: held, jobPids: jobPids, exempt: exempt,
                  protection: Classifier.protections(procs, cfg, selfPids))
    }

    private init(cfg: Config, procs: [pid_t: Proc], rates: [pid_t: Rate], held: [HeldInfo], jobPids: Set<pid_t>,
                 exempt: Set<String>, protection: [pid_t: String]) {
        self.cfg = cfg
        self.procs = procs
        self.rates = rates
        self.jobPids = jobPids
        self.exempt = exempt
        var h: [pid_t: HeldInfo] = [:]
        for e in held where procs[e.pid]?.start == e.start { h[e.pid] = e }
        self.held = h
        self.protection = protection
    }

    /// The same sample with other holds and exemptions (say, after the guard acted). The protection rules,
    /// the costly part (every process, every rule), are not worked out again.
    func with(held: [HeldInfo], exempt: Set<String>) -> Classifier {
        Classifier(cfg: cfg, procs: procs, rates: rates, held: held, jobPids: jobPids, exempt: exempt, protection: protection)
    }

    // MARK: rules

    /// The argument that marks a tool server, if any. The program itself counts by its file name
    /// ("/opt/homebrew/bin/mcp-grafana"); other paths don't ("/x/mcp-demo/run.py" is not one).
    static func toolServerToken(_ args: [String]) -> String? {
        for (i, raw) in args.enumerated() {
            var t = raw.lowercased()
            if t.hasPrefix("@modelcontextprotocol/") { return raw }
            if i == 0, t.contains("/") { t = (t as NSString).lastPathComponent }
            if t.contains("/") { continue }
            if t == "mcp" || t.hasPrefix("mcp-") || t.hasPrefix("mcp_") || t.hasSuffix("-mcp") {
                return i == 0 ? (raw as NSString).lastPathComponent : raw
            }
        }
        return nil
    }

    /// How a shell was started, read from its arguments.
    enum ShellMode {
        case login      // "-zsh": a terminal's login shell
        case command    // `-c` (also in a group such as `-lc`): a one-off command
        case stdin      // `-s`: commands from standard input
        case script     // a script file
        case keyboard   // no file and no command: reading the keyboard
    }

    /// Long options whose value is the next argument (not a script file).
    static let shellValueOptions: Set<String> = ["--rcfile", "--init-file", "--emulate", "--init-command"]

    /// Option values are not script files: `-o NAME`, `+o NAME` and `-O NAME` (also inside a group such as
    /// `-eo pipefail`), `--rcfile FILE` and `--init-file FILE` (bash; VS Code's terminal uses the latter),
    /// `--emulate MODE` (zsh), and fish's `-C CMD` / `--init-command CMD` (also VS Code's terminal).
    static func shellMode(_ args: [String]) -> ShellMode { shellStart(args).mode }

    /// `shellMode`, and whether `-i` (also inside a group, such as `-ic`) turned job control on before the
    /// command or script: such a shell takes the terminal back when a child of it stops.
    static func shellStart(_ args: [String]) -> (mode: ShellMode, jobControl: Bool) {
        guard let first = args.first else { return (.keyboard, false) }
        if first.hasPrefix("-") { return (.login, true) }
        let fish = (first as NSString).lastPathComponent == "fish"
        var jobControl = false
        var i = 1
        while i < args.count {
            let a = args[i]
            i += 1
            if a == "--" { continue }
            if shellValueOptions.contains(a) { i += 1; continue }
            if a == "--interactive" { jobControl = true; continue }
            if a == "--command" || a.hasPrefix("--command=") { return (.command, jobControl) }   // fish's long -c
            if a.hasPrefix("-") || a.hasPrefix("+") {
                if a.hasPrefix("--") { continue }
                let letters = a.dropFirst()
                if a.hasPrefix("-") && letters.contains("i") { jobControl = true }
                if letters.contains("c") { return (.command, jobControl) }
                if letters.contains("s") { return (.stdin, jobControl) }
                if letters.contains(where: { $0 == "o" || $0 == "O" || (fish && $0 == "C") }) { i += 1 }   // its value follows
                continue
            }
            return (.script, jobControl)
        }
        return (.keyboard, jobControl)
    }

    /// A shell running a script file: not a one-off command, not commands from stdin, not a login shell,
    /// and not reading the keyboard.
    static func runsScript(_ args: [String]) -> Bool { shellMode(args) == .script }

    private enum Kind { case agent, server, other }

    /// Rules that need only the process itself: (e), (a), (b), (d), (f).
    static func ownProtection(_ p: Proc, _ cfg: Config, selfPids: Set<pid_t>) -> String? { own(p, cfg, selfPids).why }

    private static func own(_ p: Proc, _ cfg: Config, _ selfPids: Set<pid_t>) -> (why: String?, kind: Kind) {
        let agentPath = cfg.protectedPath(exe: p.exe, argv0: p.args.first)
        let token = agentPath == nil ? toolServerToken(p.args) : nil
        let kind: Kind = agentPath != nil ? .agent : token != nil ? .server : .other
        if selfPids.contains(p.pid) { return ("heat itself, never touched", kind) }
        let n = p.name.lowercased()
        if Config.builtinIgnoreLower.contains(n) { return ("shells, terminals and the guard itself are never touched", kind) }
        if cfg.isIgnoredName(n) { return ("\(p.name) is on your ignoreNames list, so it is never touched", kind) }
        if let agentPath { return ("a protected program (its path contains \"\(agentPath)\"), never touched", kind) }
        if let token { return ("a tool server (argument \"\(token)\"), never touched", kind) }
        if let c = p.cwd, cfg.inIgnoredFolder(c) { return ("working in \(tilde(c)), one of your ignoreFolders, so never touched", kind) }
        return (nil, kind)
    }

    private static func protections(_ procs: [pid_t: Proc], _ cfg: Config, _ selfPids: Set<pid_t>) -> [pid_t: String] {
        var why: [pid_t: String] = [:]
        var agents = Set<pid_t>()
        var servers = Set<pid_t>()
        for p in procs.values {
            let o = own(p, cfg, selfPids)
            why[p.pid] = o.why
            if o.kind == .agent { agents.insert(p.pid) } else if o.kind == .server { servers.insert(p.pid) }
        }
        for p in procs.values where !agents.contains(p.pid) && agents.contains(p.ppid) {
            if Config.shells.contains(p.name) && !runsScript(p.args) { continue }   // project work runs through it
            servers.insert(p.pid)
            if why[p.pid] == nil {
                why[p.pid] = "tool server started by a protected program (\(procs[p.ppid]?.name ?? "?")), never touched"
            }
        }
        for p in procs.values where why[p.pid] == nil {
            var up = p.ppid
            for _ in 0..<64 {
                guard let parent = procs[up], parent.pid != p.pid else { break }
                if servers.contains(parent.pid) {
                    why[p.pid] = "started by the tool server \(parent.name), never touched"
                    break
                }
                up = parent.ppid
            }
        }
        return why
    }

    /// A shell in a terminal that you type into, or that runs with job control: freezing its direct child
    /// would make it print "suspended" and take the terminal back. That is a login shell; one started with
    /// `-i` (job control on, even running a command or a script); and one given no script and no command
    /// (whatever options it was started with, e.g. VS Code's `bash --init-file FILE`), as long as its standard
    /// input is the terminal: `cmd | bash -s` reads a pipe, not you. When that can't be told, the arguments
    /// decide (the safe side).
    static func isInteractiveShell(_ p: Proc?) -> Bool {
        guard let p, Config.shells.contains(p.name), p.hasTTY else { return false }
        let start = shellStart(p.args)
        if start.mode == .login || start.jobControl { return true }
        switch start.mode {
        case .keyboard, .stdin: return p.stdinTTY != false
        case .login, .command, .script: return false
        }
    }

    /// Programs that read the keyboard (editors, pagers, interactive prompts): run with `heat run` in a
    /// terminal, pausing one would freeze the terminal, so they are only ever slowed.
    static let interactiveNames: Set<String> = [
        "vim", "nvim", "vi", "view", "emacs", "nano", "pico", "micro", "hx", "helix", "kak", "less", "more", "most",
        "man", "top", "htop", "btop", "tig", "lazygit", "mc", "ranger", "nnn", "fzf",
    ]
    /// Interpreters that open an interactive prompt when given no script or command.
    static let promptNames: Set<String> = [
        "python", "ipython", "ipython3", "node", "ruby", "irb", "pry", "lua", "luajit", "julia", "r", "ghci",
        "ocaml", "utop", "guile", "racket", "sbcl", "scala", "sqlite3", "psql", "mysql", "redis-cli", "bun", "deno",
    ]

    /// Reading the keyboard in a terminal: an editor or pager, or an interpreter at its prompt.
    static func isInteractiveTool(_ p: Proc) -> Bool {
        guard p.hasTTY else { return false }
        let n = p.name.lowercased()
        if interactiveNames.contains(n) { return true }
        guard promptNames.contains(n.hasPrefix("python") ? "python" : n) else { return false }
        return p.args.dropFirst().allSatisfy { $0.hasPrefix("-") }   // no script, module or command given
    }

    /// Part of macOS itself (Dock, Finder, loginwindow and friends): never paused by hand.
    static func isSystem(_ p: Proc) -> Bool {
        guard let e = p.exe else { return false }
        return ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/Library/Apple/"].contains { e.hasPrefix($0) }
    }

    // MARK: verdicts

    /// The folder that makes it project work: a `heat run` job's folder, or a folder inside a root.
    private func projectFolder(_ p: Proc) -> String? {
        if jobPids.contains(p.pid) { return p.cwd ?? "" }
        if let c = p.cwd, cfg.inRoots(c) { return c }
        return nil
    }

    /// Why the process is never touched (one of the protection rules), nil when it isn't protected.
    func protection(_ pid: pid_t) -> String? { protection[pid] }

    /// Why it may not be paused, by you or by the guard (it may still be slowed unless it is protected
    /// or part of macOS), nil when it may.
    func pauseBlocker(_ pid: pid_t) -> String? {
        guard let p = procs[pid] else { return "it is no longer running" }
        if let prot = protection[pid] { return prot }
        if Classifier.isSystem(p) { return "it is part of macOS" }
        if jobPids.contains(pid) {
            if Classifier.isInteractiveTool(p) {
                return "it is reading the keyboard in a terminal, and pausing it would freeze that terminal"
            }
        } else if Classifier.isInteractiveShell(procs[p.ppid]) {
            return "it was typed into a terminal, and pausing it would take the terminal away (start it with heat run to allow pausing)"
        }
        return nil
    }

    /// The folder when it is busy project work the guard may slow or pause automatically, nil otherwise.
    /// A process the guard already holds still counts while held (a paused process uses no CPU).
    func isProject(_ pid: pid_t) -> String? {
        guard let p = procs[pid], protection[pid] == nil, !exempt.contains(HeldInfo.key(pid, p.start)),
              let folder = projectFolder(p) else { return nil }
        return (rates[pid]?.cpu ?? 0) >= cfg.minCPUPercent || held[pid] != nil ? folder : nil
    }

    func verdict(_ pid: pid_t) -> Verdict {
        guard let p = procs[pid] else { return Verdict(status: .idle, why: "no longer running", folder: nil, canPause: false) }
        let cpu = rates[pid]?.cpu ?? 0
        let folder = projectFolder(p)
        let job = jobPids.contains(pid)
        let prot = protection[pid]
        let canPause = pauseBlocker(pid) == nil
        func v(_ s: ProcStatus, _ why: String) -> Verdict { Verdict(status: s, why: why, folder: folder, canPause: canPause) }
        let place = folder.map { $0.isEmpty ? "" : " in \(tilde($0))" } ?? ""

        if let h = held[pid], h.frozen {
            return v(.paused, h.manual ? "paused by you; it stays paused until you resume it"
                                       : "paused by the guard until the Mac cools" + (place.isEmpty ? "" : " (it was working\(place))"))
        }
        if let h = held[pid], h.eased {
            return v(.slowed, h.manual ? "slowed by you to the efficiency cores until you resume it"
                                       : "moved to the efficiency cores by the guard until the Mac cools (\(pct(cpu)) CPU now)")
        }
        if let prot { return v(.protected, prot) }
        if exempt.contains(HeldInfo.key(pid, p.start)) {
            return v(.watched, "you resumed it, so the guard leaves it alone until it exits (\(pct(cpu)) CPU now)")
        }
        if folder != nil {
            if cpu >= cfg.minCPUPercent {
                return v(.watched, (job ? "started with heat run" + place : "working" + place) + ", using \(pct(cpu)) CPU")
            }
            return v(.idle, (job ? "a heat run job" : "project work") + place
                     + ", but only \(pct(cpu)) CPU (the guard steps in from \(pct(cfg.minCPUPercent)))" + stoppedNote(p))
        }
        if cpu >= Classifier.busyCPU {
            return v(.outside, "busy (\(pct(cpu)) CPU) but not in a project folder, so the guard leaves it alone")
        }
        return v(.idle, "not busy (\(pct(cpu)) CPU)" + stoppedNote(p))
    }

    private func stoppedNote(_ p: Proc) -> String { p.stopped ? "; stopped (suspended) right now" : "" }

    /// The busiest processes (at least `busyCPU`), most watts first, for `heat status` and state.json:
    /// pid, name, cpu, watts, pcore, project, folder, cmd and the verdict's status.
    func busy(limit: Int = 8) -> [[String: Any]] {
        rates.filter { $0.value.cpu >= Classifier.busyCPU && procs[$0.key] != nil }
            .sorted { ($0.value.watts, $0.value.cpu, $1.key) > ($1.value.watts, $1.value.cpu, $0.key) }
            .prefix(max(0, limit))
            .compactMap { pid, r in
                guard let p = procs[pid] else { return nil }
                let v = verdict(pid)
                return ["pid": Int(pid), "name": p.name, "cpu": round1(r.cpu), "watts": (r.watts * 100).rounded() / 100,
                        "pcore": round1(r.pcore), "project": v.folder != nil && protection[pid] == nil,
                        "folder": v.folder ?? "", "cmd": shortCommand(args: p.args), "status": v.status.rawValue]
            }
    }
}

func pct(_ x: Double) -> String { String(format: "%.0f%%", x) }

/// The path with your home folder written as ~.
func tilde(_ path: String) -> String {
    let home = Paths.home
    if path == home { return "~" }
    return path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
}
