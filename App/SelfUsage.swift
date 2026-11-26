import Foundation

/// Which processes are this app: Heat itself plus the WebKit helpers that run and draw its page (they
/// are separate processes, started by macOS on the app's behalf). The guard never touches them, and
/// their power and CPU added together are what the window shows as its own cost.
final class SelfUsage {
    private typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t
    /// macOS's record of which app a process works for (what Activity Monitor uses to group helpers
    /// under their app). Private, so looked up at run time; nil if a future macOS drops it.
    private static let responsible: ResponsibleFn? =
        dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")   // RTLD_DEFAULT
            .map { unsafeBitCast($0, to: ResponsibleFn.self) }

    let me = getpid()
    private let myStart: UInt64
    /// Normally the app itself. When it was started from a terminal, macOS holds the terminal responsible
    /// for the app and for its helpers alike.
    private let myResponsible: pid_t?
    /// The answer per process, kept while it lives (helpers don't change owner). Guarded by `lock`: the
    /// window's sampling asks on its own queue while `--measure` asks on the main thread.
    private var known: [pid_t: (start: UInt64, mine: Bool)] = [:]
    private let lock = NSLock()

    init() {
        myStart = Procs.get(getpid())?.start ?? 0
        myResponsible = SelfUsage.responsible?(getpid())
    }

    /// How the helpers were found, for --measure's report.
    var method: String {
        guard SelfUsage.responsible != nil else { return "WebKit helpers started after the app (no responsibility lookup)" }
        return myResponsible == me ? "processes macOS holds this app responsible for"
            : "WebKit helpers sharing this app's responsible process (it was started from a terminal)"
    }

    /// This app's processes among `procs` (always including the app). Safe to call from any thread.
    func pids(in procs: [pid_t: Proc]) -> Set<pid_t> {
        lock.lock()
        defer { lock.unlock() }
        var out: Set<pid_t> = [me]
        var next: [pid_t: (start: UInt64, mine: Bool)] = [:]
        next.reserveCapacity(procs.count)
        for p in procs.values {
            let mine: Bool
            if let k = known[p.pid], k.start == p.start { mine = k.mine } else { mine = isMine(p) }
            next[p.pid] = (p.start, mine)
            if mine { out.insert(p.pid) }
        }
        known = next
        return out
    }

    private func isMine(_ p: Proc) -> Bool {
        if p.pid == me { return true }
        let helper = p.name.hasPrefix("com.apple.WebKit.") && p.start >= myStart
        guard let f = SelfUsage.responsible, let mine = myResponsible else { return helper }
        let r = f(p.pid)
        if mine == me { return r == me }
        // Started from a terminal: everything that terminal started shares its responsible process,
        // so only the WebKit helpers started after this app count.
        return r == me || (helper && r == mine)
    }

    /// Watts and CPU (% of one core) of `pids` over the last sample; nil before there are any rates.
    static func total(_ pids: Set<pid_t>, _ rates: [pid_t: Rate]) -> (appWatts: Double, appCPU: Double)? {
        guard !rates.isEmpty else { return nil }
        var w = 0.0, c = 0.0
        for pid in pids { if let r = rates[pid] { w += r.watts; c += r.cpu } }
        return (w, c)
    }
}

/// The app's own cost over a stretch of time, from the kernel's running CPU-time and energy counters
/// (the same counters the window's "this window" figure comes from), for `--measure`.
struct CostMeter {
    struct Part { let pid: pid_t; let name: String; let cpu: Double; let watts: Double }
    private let begin: [pid_t: Proc]
    private let t0 = Procs.monotonicNs()

    init(_ who: SelfUsage) {
        let procs = Procs.scan()
        let mine = who.pids(in: procs)
        begin = procs.filter { mine.contains($0.key) }
    }

    /// Per-process and total CPU (% of one core) and watts since `init`. Helpers that started meanwhile
    /// count from zero; any that exited meanwhile are listed as gone (their last stretch is unknown).
    func finish(_ who: SelfUsage) -> (parts: [Part], gone: [String], seconds: Double) {
        let dt = Double(Procs.monotonicNs() &- t0) / 1e9
        let procs = Procs.scan()
        let mine = who.pids(in: procs)
        let now = procs.filter { mine.contains($0.key) }
        var parts: [Part] = []
        for p in now.values {
            let a = begin[p.pid].flatMap { $0.start == p.start ? $0.usage : nil } ?? Usage(cpuNs: 0, pcpuNs: 0, energyNj: 0, mem: 0)
            let cpu = Double(p.usage.cpuNs &- min(a.cpuNs, p.usage.cpuNs)) / 1e9 / dt * 100
            let w = Double(p.usage.energyNj &- min(a.energyNj, p.usage.energyNj)) / 1e9 / dt
            parts.append(Part(pid: p.pid, name: p.name, cpu: cpu, watts: w))
        }
        let gone = begin.values.filter { now[$0.pid]?.start != $0.start }.map { "\($0.name) (pid \($0.pid))" }
        return (parts.sorted { $0.cpu > $1.cpu }, gone, dt)
    }
}
