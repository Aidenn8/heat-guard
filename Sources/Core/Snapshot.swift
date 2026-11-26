import Foundation

/// Everything the app shows, as one JSON-ready dictionary (contract version 1).
enum Snapshot {
    static let version = 1
    static let maxEvents = 200

    static func make(sample: Sample, guardState: GuardState?, cfg: Config, events: [[String: Any]],
                     selfUsage: (appWatts: Double, appCPU: Double)?, selfPids: Set<pid_t> = []) -> [String: Any] {
        let g = guardState?.running == true ? guardState : nil
        let held = g?.held ?? []
        let exempt = g?.exempt ?? []
        let jobPids = Jobs.descendants(sample.procs, Jobs.list())
        let c = Classifier(cfg: cfg, procs: sample.procs, rates: sample.rates, held: held, jobPids: jobPids,
                           exempt: exempt, selfPids: selfPids)
        let heldBy = Dictionary(held.map { ($0.pid, $0) }, uniquingKeysWith: { a, _ in a })

        let ordered = sample.procs.values.sorted { a, b in
            let (wa, wb) = (sample.rates[a.pid]?.watts ?? 0, sample.rates[b.pid]?.watts ?? 0)
            if wa != wb { return wa > wb }
            let (ca, cb) = (sample.rates[a.pid]?.cpu ?? 0, sample.rates[b.pid]?.cpu ?? 0)
            return ca != cb ? ca > cb : a.pid < b.pid
        }
        let processes: [[String: Any]] = ordered.map { p in
            let r = sample.rates[p.pid]
            let v = c.verdict(p.pid)
            let h = heldBy[p.pid].flatMap { $0.start == p.start ? $0 : nil }
            let label = v.folder.map(projectLabel) ?? ""
            return [
                "pid": Int(p.pid), "ppid": Int(p.ppid), "name": p.name,
                "cmd": shortCommand(args: p.args, max: 120),
                "folder": p.cwd.map(tilde) ?? NSNull(),
                "project": label.isEmpty ? NSNull() : label,
                "cpu": num(r?.cpu ?? 0, 1), "pcore": num(r?.pcore ?? 0, 1), "watts": num(r?.watts ?? 0, 3),
                "mem": Int(clamping: p.usage.mem), "started": Int(p.start / 1_000_000),
                "status": v.status.rawValue, "manual": h?.manual ?? false,
                "exempt": exempt.contains(HeldInfo.key(p.pid, p.start)), "canPause": v.canPause, "why": v.why,
            ]
        }

        let r = sample.reading
        let pw = sample.power
        let processW = sample.rates.values.reduce(0) { $0 + $1.watts }
        let guardRate = g.flatMap { sample.rates[$0.pid] }
        let lastCheck = guardState?.lastCheck
        return [
            "v": version,
            "t": num(sample.t, 1),
            "drill": false,
            "guard": [
                "running": g != nil,
                "pid": g.map { Int($0.pid) } ?? NSNull(),
                "level": g?.level ?? 0,
                "levelName": g.map { levelName($0.level) } ?? "OFF",
                "reason": g?.reason ?? "the guard is not running",
                "levelSince": num(g?.levelSince, 1),
                "interval": num(g?.interval ?? cfg.intervalSeconds, 1),
                "lastCheck": num(lastCheck, 1),
                "nextCheck": num(g.flatMap { s in s.lastCheck.map { $0 + s.interval } }, 1),
                "snoozedUntil": num(guardState?.snoozedUntil, 0),
                "warnings": g?.warnings ?? [],
            ] as [String: Any],
            "sensors": [
                "battery": num(r.battery, 1), "batteryVirtual": num(r.batteryVirtual, 1),
                "chip": num(r.chip, 1), "ssd": num(r.ssd, 1),
                "pressure": r.pressure, "pressureName": ThermalPressure.name(r.pressure),
                "trend": num(g?.trend, 2), "etaMinutes": num(g?.eta, 0),
            ] as [String: Any],
            "power": [
                "system": num(pw.systemW, 1), "processes": num(processW, 1),
                "adapterWatts": pw.adapterW ?? NSNull(), "onAC": pw.onAC ?? NSNull(),
                "charging": pw.charging ?? NSNull(), "charge": pw.charge ?? NSNull(),
                "health": pw.health ?? NSNull(), "cycles": pw.cycles ?? NSNull(),
                "batteryW": num(pw.batteryW, 1), "inW": num(pw.inW, 1),
            ] as [String: Any],
            "limits": [
                "batteryCalm": num(cfg.batteryCalm, 1), "batteryEase": num(cfg.batteryEase, 1),
                "batteryPause": num(cfg.batteryPause, 1), "chipCalm": num(cfg.chipCalm, 1),
                "chipEase": num(cfg.chipEase, 1), "pressurePause": cfg.pressurePause,
                "minCPUPercent": num(cfg.minCPUPercent, 1), "roots": cfg.roots,
                // As written in the settings (your own names, not the built-in ones), for the page to show.
                "ignoreNames": cfg.ignoreNames, "protectPaths": cfg.protectPaths,
                "pressureChipMin": num(cfg.pressureChipMin, 1),
            ] as [String: Any],
            "processes": processes,
            "self": [
                "appWatts": num(selfUsage?.appWatts, 3), "appCPU": num(selfUsage?.appCPU, 1),
                "guardWatts": num(guardRate?.watts, 3), "guardCPU": num(guardRate?.cpu, 2),
            ] as [String: Any],
            "events": Array(events.suffix(maxEvents)),
        ]
    }

    /// The snapshot as JSON text; nil if it can't be encoded (never raises). Pretty output sorts the
    /// keys for reading; compact output doesn't (sorting doubles the cost of a once-a-second push).
    static func json(_ snapshot: [String: Any], pretty: Bool = false) -> String? {
        guard JSONSerialization.isValidJSONObject(snapshot),
              let d = try? JSONSerialization.data(withJSONObject: snapshot, options: pretty ? [.prettyPrinted, .sortedKeys] : [])
        else { return nil }
        return String(decoding: d, as: UTF8.self)
    }

    /// A number rounded to `places` decimals that prints that way in JSON (a plain Double prints as
    /// 30.399999999999999); NSNull for a missing or non-finite value.
    static func num(_ x: Double?, _ places: Int) -> Any {
        guard let x, x.isFinite else { return NSNull() }
        let p = max(0, min(places, 6))
        let scaled = (abs(x) * pow(10, Double(p))).rounded()
        guard scaled < 1e15 else { return x }
        return NSDecimalNumber(mantissa: UInt64(scaled), exponent: Int16(-p), isNegative: x < 0 && scaled > 0)
    }
}

/// The guard's events.log (one line per change), rotated like log.csv: past `rotateBytes` it becomes
/// events.1.log (replacing the one before) and a new events.log starts.
enum EventLog {
    static let rotateBytes = 1_000_000

    /// Append one event, "yyyy-MM-dd HH:mm:ss text", moving a full events.log to events.1.log first.
    static func append(_ msg: String, now: Date = Date(), rotateAt: Int = rotateBytes) {
        var st = stat()
        if stat(Paths.events, &st) == 0, Int(st.st_size) > rotateAt { rename(Paths.events, Paths.oldEvents) }
        appendLine("\(timestamp(now)) \(msg)\n", to: Paths.events)
    }
}

/// The guard's events, read from the end of events.log (and of events.1.log when events.log alone is short).
enum Events {
    /// The last answer of `tail`, reused while both files keep the same inode, size and modification time
    /// (the app asks every second; the files change a few times a day).
    private static var cache: (key: String, n: Int, events: [[String: Any]])?
    private static let cacheLock = NSLock()

    /// The last `n` events, oldest first: `t` (seconds since 1970), `text`, and `kind`:
    /// "action" for level changes (lines with "→"), "warn" for warnings, otherwise "info".
    static func tail(_ n: Int) -> [[String: Any]] {
        guard n > 0 else { return [] }
        let key = statKey(Paths.events) + "|" + statKey(Paths.oldEvents)
        cacheLock.lock()
        defer { cacheLock.unlock() }
        if let c = cache, c.key == key, c.n == n { return c.events }
        var r = lastLines(Paths.events, n) ?? (lines: [], whole: true, complete: true)
        if r.lines.count < n, r.whole, let old = lastLines(Paths.oldEvents, n - r.lines.count) {
            r.lines = old.lines + r.lines   // events.log was rotated a short while ago: the rest is in events.1.log
            r.complete = r.complete && old.complete
        }
        let events = r.lines.map { parse($0) }
        cache = r.complete ? (key, n, events) : nil
        return events
    }

    /// Every event at or after `since` (seconds since 1970) in both files, oldest first.
    static func all(since: Double) -> [[String: Any]] {
        var out: [[String: Any]] = []
        for path in [Paths.oldEvents, Paths.events] {
            guard let data = FileManager.default.contents(atPath: path) else { continue }
            for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
                let e = parse(line)
                guard let t = e["t"] as? Double, t >= since else { continue }
                out.append(e)
            }
        }
        return out
    }

    /// "inode:size:mtime", or "" when the file isn't there.
    private static func statKey(_ path: String) -> String {
        var st = stat()
        guard stat(path, &st) == 0 else { return "" }
        return "\(st.st_ino):\(st.st_size):\(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }

    /// The last `n` lines of a file (fewer if it has fewer), read from its end; `whole`: the read reached its
    /// start; `complete`: everything asked for was read. Nil when it can't be opened.
    private static func lastLines(_ path: String, _ n: Int) -> (lines: [String], whole: Bool, complete: Bool)? {
        let fd = open(path, O_RDONLY)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0 else { return nil }
        let want = min(Int(st.st_size), max(64 * 1024, n * 512))
        let from = off_t(Int(st.st_size) - want)
        var buf = [UInt8](repeating: 0, count: want)
        var got = 0
        while got < want {
            let r = buf[got...].withUnsafeMutableBytes { pread(fd, $0.baseAddress, $0.count, from + off_t(got)) }
            if r < 0 && errno == EINTR { continue }
            if r <= 0 { break }
            got += r
        }
        var lines = String(decoding: buf.prefix(got), as: UTF8.self).split(separator: "\n")
        if from > 0, !lines.isEmpty { lines.removeFirst() }   // probably cut in the middle
        return (lines.suffix(n).map(String.init), from == 0, got == want)
    }

    /// One events.log line: "yyyy-MM-dd HH:mm:ss text". `t` is NSNull for a line without a timestamp.
    static func parse<S: StringProtocol>(_ line: S) -> [String: Any] {
        let s = String(line)
        var t: Any = NSNull()
        var text = s
        if s.count > 20, let d = eventTimeFormat.date(from: String(s.prefix(19))) {
            t = d.timeIntervalSince1970
            text = String(s.dropFirst(20))
        }
        return ["t": t, "text": text, "kind": kind(text)]
    }

    static func kind(_ text: String) -> String {
        if text.contains("→") { return "action" }
        let l = text.lowercased()
        return ["warning", "warming", "missing", "not valid", "failed", "can't"].contains { l.contains($0) } ? "warn" : "info"
    }
}
