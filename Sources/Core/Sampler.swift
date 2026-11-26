import Foundation

/// How hard one process worked between two samples.
struct Rate {
    /// Percent of one core (200 = two cores flat out).
    var cpu: Double
    /// Percent of its CPU time that ran on the performance cores (the rest ran on the efficiency cores).
    var pcore: Double
    /// Power the kernel attributes to it.
    var watts: Double
}

struct Sample {
    /// Wall-clock time of the sample, seconds since 1970.
    let t: Double
    let reading: Reading
    let power: PowerReading
    /// All of this user's processes, with executable, arguments and working folder filled in.
    let procs: [pid_t: Proc]
    /// Per-process rates since the previous sample; empty on the first call.
    let rates: [pid_t: Rate]
}

/// Takes repeated samples of the Mac and every one of this user's processes. Rates come from the
/// difference between consecutive samples, timed with a clock that stops while the Mac sleeps
/// (as process CPU time does).
final class Sampler {
    private var prev: [pid_t: Proc] = [:]
    private var prevAt: UInt64 = 0
    private var lastRates: [pid_t: Rate] = [:]
    /// Executable and arguments per process, looked up once. Keyed by start and name too, because
    /// exec keeps the pid and start time but changes the name.
    private var details: [pid_t: (start: UInt64, name: String, exe: String?, args: [String])] = [:]

    /// Samples closer together than this reuse the previous rates instead of dividing by a tiny interval.
    static let minInterval = 0.2

    /// Working folders: nil looks one up for every process (the app shows them all). Otherwise at most this
    /// many per sample, for processes using at least `cwdMinCPU` percent, most watts first, plus every
    /// process in `cwdAlways` (the guard's held processes). This bounds the guard's work per check.
    var cwdLimit: Int? = nil
    var cwdMinCPU = 0.0
    var cwdAlways: Set<pid_t> = []
    /// A folder lookup slower than this (it can block, e.g. on a network volume that went away) is not
    /// tried again for that process for `slowSkip` seconds.
    static let slowLookup = 0.2
    static let slowSkip = 600.0
    private var slowUntil: [pid_t: (start: UInt64, until: UInt64)] = [:]

    /// A sample taken more than this many seconds after the previous one starts over like a first sample
    /// (no rates): the app stops sampling while its window is hidden, and an average over the whole time
    /// it was hidden would not be "now". Nil (the guard, which checks every 20 s or so) means no limit.
    var maxGap: Double? = nil
    /// Read the temperatures (about 18 ms, most of a sample's cost) at most once per this many seconds and
    /// reuse the last reading in between; 0 reads them on every sample.
    var readingEvery = 0.0
    var readSensors: () -> Reading = Reading.sample
    private var lastReading: (reading: Reading, at: UInt64)?

    init() {}

    func sample() -> Sample {
        let t = Date().timeIntervalSince1970
        let scanned = Procs.scan()
        let now = Procs.monotonicNs()
        var procs: [pid_t: Proc] = [:]
        procs.reserveCapacity(scanned.count)
        var kept: [pid_t: (start: UInt64, name: String, exe: String?, args: [String])] = [:]
        for (pid, var p) in scanned {
            if let d = details[pid], d.start == p.start, d.name == p.name {
                p.exe = d.exe
                p.args = d.args
            } else {
                p.exe = Procs.exePath(pid)
                p.args = Procs.args(pid)
            }
            if !p.args.isEmpty { kept[pid] = (p.start, p.name, p.exe, p.args) }   // empty: try again next time
            // Is a shell in a terminal reading you, or a pipe? Asked every time (it can change), of shells only.
            if p.hasTTY, Config.shells.contains(p.name) { p.stdinTTY = Procs.stdinIsTerminal(pid) }
            procs[pid] = p
        }
        details = kept

        var rates: [pid_t: Rate] = [:]
        let dt = Double(now &- prevAt) / 1e9
        if prevAt == 0 || maxGap.map({ dt > $0 }) == true {
            (prev, prevAt, lastRates) = (procs, now, [:])
        } else if dt >= Sampler.minInterval {
            rates = Sampler.rates(from: prev, to: procs, seconds: dt)
            (prev, prevAt, lastRates) = (procs, now, rates)
        } else {
            rates = lastRates.filter { procs[$0.key]?.start == prev[$0.key]?.start }
        }

        for pid in cwdWanted(procs, rates) {
            guard let p = procs[pid] else { continue }
            procs[pid]?.cwd = lookUpCwd(p)
        }
        slowUntil = slowUntil.filter { procs[$0.key]?.start == $0.value.start && $0.value.until > now }
        return Sample(t: t, reading: reading(now), power: Power.read(), procs: procs, rates: rates)
    }

    private func reading(_ now: UInt64) -> Reading {
        if readingEvery > 0, let last = lastReading, Double(now &- last.at) / 1e9 < readingEvery { return last.reading }
        let r = readSensors()
        lastReading = (r, now)
        return r
    }

    private func cwdWanted(_ procs: [pid_t: Proc], _ rates: [pid_t: Rate]) -> [pid_t] {
        guard let limit = cwdLimit else { return Array(procs.keys) }
        var out = cwdAlways.filter { procs[$0] != nil }
        let busy = rates.filter { procs[$0.key] != nil && $0.value.cpu >= cwdMinCPU && !out.contains($0.key) }
            .sorted { $0.value.watts != $1.value.watts ? $0.value.watts > $1.value.watts : $0.value.cpu > $1.value.cpu }
        for (pid, _) in busy.prefix(max(0, limit)) { out.insert(pid) }
        return Array(out)
    }

    private func lookUpCwd(_ p: Proc) -> String? {
        let t0 = Procs.monotonicNs()
        if let s = slowUntil[p.pid], s.start == p.start, s.until > t0 { return nil }
        let cwd = Procs.cwd(p.pid)
        let t1 = Procs.monotonicNs()
        if Double(t1 &- t0) / 1e9 > Sampler.slowLookup {
            slowUntil[p.pid] = (p.start, t1 &+ UInt64(Sampler.slowSkip * 1e9))
        }
        return cwd
    }

    /// Rates for processes present in both tables with the same start time (a recycled pid is skipped).
    static func rates(from old: [pid_t: Proc], to new: [pid_t: Proc], seconds dt: Double) -> [pid_t: Rate] {
        guard dt > 0 else { return [:] }
        var out: [pid_t: Rate] = [:]
        for p in new.values {
            guard let q = old[p.pid], q.start == p.start, p.usage.cpuNs >= q.usage.cpuNs else { continue }
            let cpu = Double(p.usage.cpuNs - q.usage.cpuNs)
            let pcpu = p.usage.pcpuNs >= q.usage.pcpuNs ? Double(p.usage.pcpuNs - q.usage.pcpuNs) : 0
            let energy = p.usage.energyNj >= q.usage.energyNj ? Double(p.usage.energyNj - q.usage.energyNj) : 0
            out[p.pid] = Rate(cpu: cpu / 1e9 / dt * 100,
                              pcore: cpu > 0 ? min(100, pcpu / cpu * 100) : 0,
                              watts: energy / 1e9 / dt)
        }
        return out
    }
}
