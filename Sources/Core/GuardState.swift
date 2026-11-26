import Foundation

let levelNames = ["OK", "EASE", "PAUSE"]

func levelName(_ level: Int) -> String { levelNames.indices.contains(level) ? levelNames[level] : "?" }

/// What the background guard last reported in state.json, and whether it is still running.
struct GuardState {
    /// The guard's process is alive (see `isLive`); when false, the rest is its last report.
    var running = false
    var pid: pid_t = 0
    /// The guard's own start time (microseconds since 1970, like `Proc.start`), when it records it.
    var daemonStart: UInt64? = nil
    var level = 0
    var reason = ""
    /// Seconds since 1970.
    var levelSince: Double? = nil
    var lastCheck: Double? = nil
    var interval = 20.0
    /// Seconds since 1970; nil when not snoozed.
    var snoozedUntil: Double? = nil
    var warnings: [String] = []
    /// Battery trend in °C per 10 minutes.
    var trend: Double? = nil
    /// Minutes until the battery reaches the slow-down limit at the current trend.
    var eta: Double? = nil
    var held: [HeldInfo] = []
    /// `HeldInfo.key` of processes you resumed, which the guard leaves alone until they exit.
    var exempt: Set<String> = []

    /// Nil when there is no readable state.json.
    static func load(now: Double = Date().timeIntervalSince1970) -> GuardState? {
        guard let s = readJSON(Paths.state) as? [String: Any] else { return nil }
        func num(_ k: String) -> Double? {
            guard let v = (s[k] as? NSNumber)?.doubleValue, v.isFinite else { return nil }
            return v
        }
        var g = GuardState()
        g.pid = (s["pid"] as? NSNumber)?.int32Value ?? 0
        g.daemonStart = (s["daemonStart"] as? NSNumber)?.uint64Value
        g.level = (s["level"] as? NSNumber)?.intValue ?? 0
        g.reason = s["reason"] as? String ?? ""
        g.levelSince = num("levelSince")
        g.lastCheck = num("lastCheck") ?? num("updated")
        g.interval = num("interval").map { clampDouble($0, 1, 3600) } ?? 20
        g.warnings = s["warnings"] as? [String] ?? []
        g.trend = num("trend")
        g.eta = num("eta")
        g.held = ((s["held"] as? [[String: Any]]) ?? []).compactMap(HeldInfo.init)
        for e in (s["exempt"] as? [Any]) ?? [] {
            if let k = e as? String { g.exempt.insert(k) }
            else if let o = e as? [String: Any], let h = HeldInfo(o) { g.exempt.insert(HeldInfo.key(h.pid, h.start)) }
        }
        // The snooze file is what the guard obeys, so it is fresher than the copy in state.json.
        let until = Snooze.until().timeIntervalSince1970
        g.snoozedUntil = until > now ? until : nil
        g.running = isLive(pid: g.pid, daemonStart: g.daemonStart, updated: num("updated"), interval: g.interval, now: now)
        return g
    }

    /// With a recorded start time: alive and still the same process, however old the last report is
    /// (the Mac may just have woken from sleep). Without one (older guards): alive and reported recently.
    static func isLive(pid: pid_t, daemonStart: UInt64?, updated: Double?, interval: Double, now: Double) -> Bool {
        guard pid > 0, kill(pid, 0) == 0 else { return false }
        if let daemonStart { return Procs.get(pid)?.start == daemonStart }
        guard let updated else { return false }
        return now - updated < 3 * interval + 5
    }
}

/// Processes you resumed while the guard held them, as `HeldInfo.key` ("pid:start"): the guard leaves
/// them alone until they exit. Kept in exempt.json so that a restart of the guard doesn't hold them again.
enum ExemptList {
    /// The saved keys; empty when there are none or the file can't be read (the worst case is that a
    /// job you resumed is slowed or paused again, which you can undo).
    static func load() -> Set<String> {
        Set(((readJSON(Paths.exempt) as? [Any]) ?? []).compactMap { $0 as? String })
    }

    @discardableResult
    static func save(_ keys: Set<String>) -> Bool { writeJSON(keys.sorted(), Paths.exempt) }

    /// The keys whose process may still be running. A key is dropped only when it is malformed or its
    /// process has certainly exited (`procs`, a fresh scan, saves asking the kernel about the ones in it).
    static func live(_ keys: Set<String>, procs: [pid_t: Proc] = [:]) -> Set<String> {
        keys.filter { key in
            let parts = key.split(separator: ":")
            guard parts.count == 2, let pid = pid_t(parts[0]), let start = UInt64(parts[1]) else { return false }
            return procs[pid]?.start == start || !Procs.isGone(pid, start: start)
        }
    }
}
