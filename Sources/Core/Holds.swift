import Foundation

/// A process the guard holds (slowed or paused), remembered in held.json so it can always be released,
/// even after a crash (the next start releases everything in held.json first). Each change is written
/// there before the signal is sent, and again after.
struct Held {
    let pid: pid_t
    let start: UInt64
    let name: String
    var folder: String
    var eased: Bool
    var frozen: Bool
    var canFreeze: Bool
    /// Held because you asked (`heat pause` / `heat slow`), not because of the heat: it stays held,
    /// whatever the level, until you resume it or the guard stops.
    var manual: Bool
    /// It already ran at background priority before the guard slowed it, so releasing leaves it there.
    var wasBackground: Bool

    var dict: [String: Any] {
        ["pid": pid, "start": start, "name": name, "folder": folder, "eased": eased, "frozen": frozen,
         "canFreeze": canFreeze, "manual": manual, "wasBackground": wasBackground]
    }

    var info: HeldInfo { HeldInfo(pid: pid, start: start, frozen: frozen, eased: eased, manual: manual) }

    init(pid: pid_t, start: UInt64, name: String, folder: String, eased: Bool, frozen: Bool, canFreeze: Bool,
         manual: Bool, wasBackground: Bool) {
        (self.pid, self.start, self.name, self.folder) = (pid, start, name, folder)
        (self.eased, self.frozen, self.canFreeze, self.manual, self.wasBackground) = (eased, frozen, canFreeze, manual, wasBackground)
    }

    /// Reads entries written by older versions too (they have no `manual` or `wasBackground`).
    init?(_ o: [String: Any]) {
        guard let pid = (o["pid"] as? NSNumber)?.int32Value, let start = (o["start"] as? NSNumber)?.uint64Value else { return nil }
        self.init(pid: pid, start: start, name: o["name"] as? String ?? "", folder: o["folder"] as? String ?? "",
                  eased: o["eased"] as? Bool ?? false, frozen: o["frozen"] as? Bool ?? false,
                  canFreeze: o["canFreeze"] as? Bool ?? false, manual: o["manual"] as? Bool ?? false,
                  wasBackground: o["wasBackground"] as? Bool ?? false)
    }
}

/// Undoing holds. The guard uses it when it starts and when it stops; `heat uninstall` uses the same pass
/// once launchd has stopped the guard, so a guard that died without releasing (killed, or crashed after its
/// last restart) can never leave a process frozen behind it.
enum Release {
    /// Undo a hold (each signal checks the start time first). True when it is undone or the process is
    /// certainly gone; false when it couldn't be done, in which case the record must be kept and tried again.
    static func undo(_ h: Held) -> Bool {
        var done = true
        if h.frozen && !Procs.thaw(h.pid, start: h.start) { done = false }
        if h.eased && !h.wasBackground && !Procs.unease(h.pid, start: h.start) { done = false }
        return done || Procs.isGone(h.pid, start: h.start)
    }

    /// Undo every hold: how many running processes were released, and the holds that couldn't be undone
    /// (to be kept in held.json and tried again).
    static func all(_ hs: [Held]) -> (released: Int, kept: [Held]) {
        var released = 0
        var kept: [Held] = []
        for h in hs {
            let running = !Procs.isGone(h.pid, start: h.start)
            if undo(h) { released += running ? 1 : 0 } else { kept.append(h) }
        }
        return (released, kept)
    }

    /// What `leftovers()` did.
    struct Outcome {
        /// Running processes released.
        var released = 0
        /// Holds that couldn't be undone yet: they stay in held.json.
        var kept: [Held] = []
        /// Why held.json couldn't be read in full, if it couldn't (the file is kept aside, never overwritten).
        var unreadable: String?
        /// exempt.json after dropping processes that have exited.
        var exempt: Set<String> = []
    }

    /// The pass a guard makes before anything else, and `heat uninstall` makes once the guard is gone: every
    /// hold in held.json is undone, held.json is rewritten with only the holds that couldn't be, and
    /// exempt.json drops the processes that have exited. A held.json that isn't (wholly) a list of holds is
    /// set aside for a person to look at rather than overwritten; the entries that could be read are still
    /// released. Call it holding daemon.lock, so no guard is acting at the same time.
    static func leftovers() -> Outcome {
        var out = Outcome()
        let list = readJSON(Paths.held) as? [Any]
        let entries = (list ?? []).compactMap { ($0 as? [String: Any]).flatMap(Held.init) }
        if FileManager.default.fileExists(atPath: Paths.held), list == nil || entries.count != list?.count {
            let kept = setAside(Paths.held).map { "kept as " + ($0 as NSString).lastPathComponent }
                ?? "it couldn't be moved aside, so it will be replaced"
            out.unreadable = "held.json from a previous run could not be read" + (entries.isEmpty ? "" : " in full") + "; \(kept)"
        }
        (out.released, out.kept) = all(entries)
        save(out.kept)
        let saved = ExemptList.load()
        out.exempt = ExemptList.live(saved)
        if out.exempt != saved { ExemptList.save(out.exempt) }
        return out
    }

    @discardableResult
    static func save(_ hs: [Held]) -> Bool { writeJSON(hs.sorted { $0.pid < $1.pid }.map(\.dict), Paths.held) }

    /// What `heat uninstall` says about it: "released everything" only when nothing is left in held.json.
    static func summary(_ o: Outcome) -> [String] {
        var lines: [String] = []
        if let w = o.unreadable { lines.append("Warning: " + w + ".") }
        if o.kept.isEmpty {
            lines.append("Released everything it had slowed or paused"
                         + (o.released > 0 ? " (\(o.released) process(es) a stopped guard had left held)." : "."))
            return lines
        }
        if o.released > 0 { lines.append("Released \(o.released) process(es) a stopped guard had left held.") }
        lines.append("Couldn't release \(o.kept.count) process(es) yet; they stay listed in \(tilde(Paths.held)):")
        for h in o.kept.sorted(by: { $0.pid < $1.pid }) {
            let what = h.frozen ? "paused" : h.eased ? "slowed" : "held"
            lines.append("  \(h.name.isEmpty ? "?" : h.name) (pid \(h.pid)), \(what)")
        }
        lines.append("Run `heat uninstall` again to try again.")
        return lines
    }
}

/// daemon.lock: one guard per HEAT_HOME, and nothing releases holds while a guard is acting on them.
enum GuardLock {
    enum Outcome {
        /// Taken: keep this descriptor open for as long as the lock is needed.
        case taken(Int32)
        case cantOpen
        /// Another process (a running guard) still held it when the wait ran out.
        case busy
    }

    /// Take the lock, waiting up to `wait` seconds for a guard that holds it (say, one still stopping).
    static func take(wait: Double) -> Outcome {
        let fd = open(Paths.lock, O_CREAT | O_RDWR | O_CLOEXEC, 0o644)
        guard fd >= 0 else { return .cantOpen }
        let deadline = Procs.monotonicNs() &+ UInt64(max(0, wait) * 1e9)
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            guard Procs.monotonicNs() < deadline else { close(fd); return .busy }
            usleep(200_000)
        }
        return .taken(fd)
    }
}
