import Foundation

/// Something you asked the guard to do: pause, slow or resume one process, snooze, or end a snooze.
struct Request {
    /// The file name without ".json"; the guard's answer goes to "<id>.done".
    let id: String
    let action: String
    let pid: pid_t?
    /// The process's start time when you asked, so a recycled pid is never acted on.
    let start: UInt64?
    let minutes: Double?
    /// When it was written, seconds since 1970.
    let t: Double
}

/// Requests travel as small JSON files in HEAT_HOME/requests ({action, pid, start, minutes, t}); SIGUSR1
/// tells the guard to read them now rather than at its next check. The guard answers each one in a
/// "<id>.done" file ({ok, text}) that the asker can wait for.
enum Requests {
    static let actions: Set<String> = ["pause", "slow", "resume", "snooze", "unsnooze"]
    /// Requests older than this are dropped unread: whoever asked has long stopped waiting.
    static let maxAge = 60.0

    /// Queue a request and wake the guard. False, with a message on stderr, when no guard that reads
    /// requests is running or the process isn't running.
    @discardableResult
    static func submit(_ action: String, pid: pid_t? = nil, minutes: Double? = nil) -> Bool {
        send(action, pid: pid, minutes: minutes) != nil
    }

    /// Like `submit`, returning the request id to wait on with `outcome(_:timeout:)`. `start`: the start time
    /// of the process meant, when the asker already knows it (the app checks it against what you saw);
    /// otherwise the start time of the process running as `pid` now.
    static func send(_ action: String, pid: pid_t? = nil, start known: UInt64? = nil, minutes: Double? = nil) -> String? {
        guard actions.contains(action) else { eprint("heat: unknown request '\(action)'"); return nil }
        guard let guardian = liveGuard() else { return nil }
        var start: UInt64?
        if let pid {
            guard pid > 1, let p = Procs.get(pid) else { eprint("heat: no process \(pid) is running"); return nil }
            start = known ?? p.start
        }
        guard let id = write(action, pid: pid, start: start, minutes: minutes) else {
            eprint("heat: couldn't write the request to \(Paths.requests)")
            return nil
        }
        guard nudge(guardian) else {
            unlink(file(id))
            eprint("heat: couldn't reach the guard (pid \(guardian.pid))")
            return nil
        }
        return id
    }

    /// Wake a running guard without a request (for example after the snooze file changed). Silent.
    @discardableResult
    static func wake() -> Bool { liveGuard(quiet: true).map(nudge) ?? false }

    /// The running guard, if it is one that reads requests. Only a guard that records its own start time
    /// handles SIGUSR1; an older one would be killed by it, so it is never sent one.
    static func liveGuard(quiet: Bool = false) -> (pid: pid_t, start: UInt64)? {
        guard let g = GuardState.load(), g.running else {
            if !quiet { eprint("heat: the guard isn't running (start it with `heat install`)") }
            return nil
        }
        guard let start = g.daemonStart, g.pid > 1 else {
            if !quiet { eprint("heat: the running guard is an older version that can't take requests; update it with `heat install`") }
            return nil
        }
        return (g.pid, start)
    }

    /// SIGUSR1 to the guard, after checking it is still the same process.
    private static func nudge(_ g: (pid: pid_t, start: UInt64)) -> Bool {
        guard g.pid > 1, g.pid != getpid(), Procs.get(g.pid)?.start == g.start else { return false }
        return kill(g.pid, SIGUSR1) == 0
    }

    private static func file(_ id: String) -> String { Paths.requests + "/\(id).json" }
    private static func answer(_ id: String) -> String { Paths.requests + "/\(id).done" }

    /// Write one request file (complete before it appears, so the guard never reads half of one). Returns its id.
    static func write(_ action: String, pid: pid_t?, start: UInt64?, minutes: Double?,
                      t: Double = Date().timeIntervalSince1970) -> String? {
        Paths.ensure()
        let id = String(format: "%013lld-%08x", Int64(clampInt(t * 1000, 0, Int.max / 2)), UInt32.random(in: 0...UInt32.max))
        var o: [String: Any] = ["action": action, "t": t]
        if let pid { o["pid"] = Int(pid) }
        if let start { o["start"] = start }
        if let minutes, minutes.isFinite { o["minutes"] = minutes }
        guard JSONSerialization.isValidJSONObject(o), let d = try? JSONSerialization.data(withJSONObject: o) else { return nil }
        let tmp = Paths.requests + "/.\(id).tmp"
        guard (try? d.write(to: URL(fileURLWithPath: tmp))) != nil else { return nil }
        guard rename(tmp, file(id)) == 0 else { unlink(tmp); return nil }
        return id
    }

    /// Read and delete every waiting request, oldest first. Requests older than `maxAge`, broken files and
    /// leftovers (half-written files, answers nobody collected) are deleted without being acted on.
    static func drain(now: Double = Date().timeIntervalSince1970) -> [Request] {
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: Paths.requests)) ?? []).sorted()
        var out: [Request] = []
        for name in names {
            let path = Paths.requests + "/" + name
            guard name.hasSuffix(".json"), !name.hasPrefix(".") else {
                if let m = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date,
                   now - m.timeIntervalSince1970 > maxAge { unlink(path) }
                continue
            }
            let data = FileManager.default.contents(atPath: path)
            unlink(path)
            guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let action = o["action"] as? String,
                  let t = (o["t"] as? NSNumber)?.doubleValue, t.isFinite, now - t <= maxAge, t - now <= maxAge else { continue }
            let minutes = (o["minutes"] as? NSNumber)?.doubleValue
            out.append(Request(id: String(name.dropLast(5)), action: action, pid: (o["pid"] as? NSNumber)?.int32Value,
                               start: (o["start"] as? NSNumber)?.uint64Value,
                               minutes: minutes.flatMap { $0.isFinite ? $0 : nil }, t: t))
        }
        return out
    }

    /// The guard's answer to one request: whether it was done, and a sentence saying what happened.
    static func reply(_ id: String, ok: Bool, text: String) {
        guard !id.isEmpty, !id.contains("/") else { return }
        writeJSON(["ok": ok, "text": text], answer(id))
    }

    /// Wait up to `timeout` seconds for the answer to a request, and collect it.
    static func outcome(_ id: String, timeout: Double) -> (ok: Bool, text: String)? {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if let o = readJSON(answer(id)) as? [String: Any], let text = o["text"] as? String {
                unlink(answer(id))
                return (o["ok"] as? Bool ?? false, text)
            }
            usleep(50_000)
        } while Date() < deadline
        return nil
    }
}
