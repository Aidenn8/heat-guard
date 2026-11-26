import Darwin
import Foundation

/// Running totals for one process since it started (proc_pid_rusage, RUSAGE_INFO_V6).
struct Usage {
    /// CPU time on any core, in nanoseconds.
    var cpuNs: UInt64
    /// The part of `cpuNs` spent on the performance cores.
    var pcpuNs: UInt64
    /// Energy the kernel attributes to it, in nanojoules (its share of the chip's power).
    var energyNj: UInt64
    /// Physical memory footprint in bytes (the figure Activity Monitor shows as Memory).
    var mem: UInt64
}

struct Proc {
    let pid: pid_t
    let ppid: pid_t
    let pgid: pid_t
    let name: String
    /// Start time in microseconds since 1970. Checked before every signal so a recycled pid is never hit.
    let start: UInt64
    let hasTTY: Bool
    let stopped: Bool
    let usage: Usage
    /// Executable path, arguments and working folder. `Procs.scan` leaves them empty;
    /// `Sampler` fills them in (caching the first two per process).
    var exe: String? = nil
    var args: [String] = []
    var cwd: String? = nil
    /// Whether its standard input (fd 0) is a terminal; nil when not looked up or it can't be told.
    /// `Sampler` looks it up for shells in a terminal only.
    var stdinTTY: Bool? = nil

    var cpuNs: UInt64 { usage.cpuNs }
}

func cString<T>(_ tuple: T) -> String {
    withUnsafeBytes(of: tuple) { raw in String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self) }
}

enum Procs {
    /// CPU times come back in Mach ticks on Apple Silicon (1 tick = 125/3 ns), not nanoseconds.
    private static let timebase: (numer: UInt64, denom: UInt64) = {
        var tb = mach_timebase_info_data_t()
        mach_timebase_info(&tb)
        return (UInt64(tb.numer), UInt64(tb.denom))
    }()

    /// Clock that stops while the Mac sleeps, like process CPU time does.
    static func monotonicNs() -> UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }

    static func myPids() -> [pid_t] {
        let uid = getuid()
        let bytes = proc_listpids(UInt32(PROC_UID_ONLY), uid, nil, 0)
        guard bytes > 0 else { return [] }
        var pids = [pid_t](repeating: 0, count: Int(bytes) / MemoryLayout<pid_t>.size + 64)
        let got = pids.withUnsafeMutableBytes {
            proc_listpids(UInt32(PROC_UID_ONLY), uid, $0.baseAddress, Int32($0.count))
        }
        return pids.prefix(max(0, Int(got)) / MemoryLayout<pid_t>.size).filter { $0 > 0 }
    }

    private static func ns(_ ticks: UInt64) -> UInt64 { ticks &* timebase.numer / timebase.denom }

    static func usage(_ pid: pid_t) -> Usage? {
        var ri = rusage_info_v6()
        let rc = withUnsafeMutablePointer(to: &ri) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V6, $0) }
        }
        guard rc == 0 else { return nil }
        return Usage(cpuNs: ns(ri.ri_user_time &+ ri.ri_system_time),
                     pcpuNs: ns(ri.ri_user_ptime &+ ri.ri_system_ptime),
                     energyNj: ri.ri_energy_nj, mem: ri.ri_phys_footprint)
    }

    static func get(_ pid: pid_t) -> Proc? {
        var b = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, size) == size, let u = usage(pid) else { return nil }
        var name = cString(b.pbi_name)
        if name.isEmpty { name = cString(b.pbi_comm) }
        return Proc(pid: pid, ppid: pid_t(b.pbi_ppid), pgid: pid_t(b.pbi_pgid), name: name,
                    start: b.pbi_start_tvsec &* 1_000_000 &+ b.pbi_start_tvusec,
                    hasTTY: b.e_tdev != UInt32.max && b.e_tdev != 0,
                    stopped: b.pbi_status == 4 /* SSTOP */, usage: u)
    }

    static func scan() -> [pid_t: Proc] {
        var out: [pid_t: Proc] = [:]
        for pid in myPids() { if let p = get(pid) { out[pid] = p } }
        return out
    }

    /// The folder the process is working in.
    static func cwd(_ pid: pid_t) -> String? {
        var info = proc_vnodepathinfo()
        let size = Int32(MemoryLayout<proc_vnodepathinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &info, size) == size else { return nil }
        let path = cString(info.pvi_cdir.vip_path)
        return path.isEmpty ? nil : path
    }

    /// Whether the process's standard input (fd 0) is a terminal (/dev/tty…, or the console): false for a
    /// pipe, a socket or a file such as /dev/null; nil when it can't be told (no such process, not ours,
    /// no fd 0).
    static func stdinIsTerminal(_ pid: pid_t) -> Bool? {
        guard pid > 0 else { return nil }
        var vnode = vnode_fdinfowithpath()
        let vnodeSize = Int32(MemoryLayout<vnode_fdinfowithpath>.size)
        if proc_pidfdinfo(pid, 0, PROC_PIDFDVNODEPATHINFO, &vnode, vnodeSize) == vnodeSize {
            let path = cString(vnode.pvip.vip_path)
            return path.hasPrefix("/dev/tty") || path == "/dev/console"
        }
        var pipe = pipe_fdinfo()
        let pipeSize = Int32(MemoryLayout<pipe_fdinfo>.size)
        if proc_pidfdinfo(pid, 0, PROC_PIDFDPIPEINFO, &pipe, pipeSize) == pipeSize { return false }
        var socket = socket_fdinfo()
        let socketSize = Int32(MemoryLayout<socket_fdinfo>.size)
        if proc_pidfdinfo(pid, 0, PROC_PIDFDSOCKETINFO, &socket, socketSize) == socketSize { return false }
        return nil
    }

    static func exePath(_ pid: pid_t) -> String? {
        var buf = [CChar](repeating: 0, count: 4096)
        return proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 ? String(cString: buf) : nil
    }

    private static let argMax: Int = {
        var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        var v: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctl(&mib, 2, &v, &size, nil, 0) == 0 ? Int(v) : 262_144
    }()

    static func args(_ pid: pid_t) -> [String] {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        // Ask for the real size first: usually a few KB, where ARG_MAX would mean a 1 MB buffer per process.
        var size = 0
        if sysctl(&mib, 3, nil, &size, nil, 0) != 0 || size <= 0 || size > argMax { size = argMax }
        var buf = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size > 4 else { return [] }
        let argc = buf.withUnsafeBytes { Int($0.loadUnaligned(as: Int32.self)) }
        var i = 4
        while i < size && buf[i] != 0 { i += 1 }   // executable path
        while i < size && buf[i] == 0 { i += 1 }   // padding
        var out: [String] = []
        while out.count < argc && i < size {
            let s = i
            while i < size && buf[i] != 0 { i += 1 }
            out.append(String(decoding: buf[s..<i], as: UTF8.self))
            i += 1
        }
        return out
    }

    /// True only when the process that started at `start` has certainly exited: its pid now belongs to
    /// another process, or the kernel says there is no such process. A failed read is not proof, and
    /// forgetting a paused process that is still there would leave it frozen for good.
    static func isGone(_ pid: pid_t, start: UInt64) -> Bool {
        guard pid > 0 else { return true }
        if let p = get(pid) { return p.start != start }
        errno = 0
        return kill(pid, 0) != 0 && errno == ESRCH   // signal 0 only asks whether the pid exists
    }

    // MARK: actions
    // Every action first checks that `pid` is still the process that started at `start` (pids get reused),
    // and never touches pid 0 or 1 or this process.

    private static func same(_ pid: pid_t, _ start: UInt64) -> Bool {
        pid > 1 && pid != getpid() && get(pid)?.start == start
    }

    /// Freeze: the process keeps its memory and state but gets no CPU time, so it makes no heat.
    @discardableResult static func freeze(_ pid: pid_t, start: UInt64) -> Bool {
        same(pid, start) && kill(pid, SIGSTOP) == 0
    }
    @discardableResult static func thaw(_ pid: pid_t, start: UInt64) -> Bool {
        same(pid, start) && kill(pid, SIGCONT) == 0
    }
    /// Ease: Darwin background priority. On Apple Silicon this confines the process to the
    /// efficiency cores (and throttles its disk I/O), which cuts its power to a fraction.
    @discardableResult static func ease(_ pid: pid_t, start: UInt64) -> Bool {
        same(pid, start) && setpriority(PRIO_DARWIN_PROCESS, id_t(pid), PRIO_DARWIN_BG) == 0
    }
    @discardableResult static func unease(_ pid: pid_t, start: UInt64) -> Bool {
        same(pid, start) && setpriority(PRIO_DARWIN_PROCESS, id_t(pid), 0) == 0
    }
    /// Already at background priority (eased by someone, or a background task by nature).
    static func isEased(_ pid: pid_t) -> Bool {
        errno = 0
        let r = getpriority(PRIO_DARWIN_PROCESS, id_t(pid))
        return errno == 0 && r != 0
    }
}

/// Waiting for a child process to end.
enum ChildWait {
    /// Wait for child `pid` to end (being stopped, say by the guard, is not ending). `code` is its exit code,
    /// or 128 + the signal that ended it, which is also in `signal` (0 when it exited by itself); nil when
    /// its status can't be read, with the reason in `error` (an errno: ECHILD when it isn't a child of this
    /// process). (Not waitid with WNOWAIT: on macOS that returns at once, over and over, while the child is
    /// stopped.)
    static func exitCode(_ pid: pid_t) -> (code: Int32?, error: Int32, signal: Int32) {
        var status: Int32 = 0
        var r: pid_t
        repeat { r = waitpid(pid, &status, 0) } while r < 0 && errno == EINTR
        guard r == pid else { return (nil, r < 0 ? errno : ECHILD, 0) }
        let sig = status & 0x7f
        return (sig == 0 ? (status >> 8) & 0xff : 128 + sig, 0, sig)
    }
}

extension ChildWait {
    /// Signals whose usual action also dumps core. A process ended by one makes macOS write a crash report.
    static let coreSignals: Set<Int32> = [SIGQUIT, SIGILL, SIGTRAP, SIGABRT, SIGEMT, SIGFPE, SIGBUS, SIGSEGV, SIGSYS]

    /// Whether `heat run` ends itself with the signal that ended its job (so a calling script's loop sees
    /// Ctrl-C), rather than exiting with 128 + it. Not for a core-dumping signal: that would also file a crash
    /// report against heat (the exit code a shell sees is the same).
    static func raisesOnDeath(_ sig: Int32) -> Bool { sig > 0 && !coreSignals.contains(sig) }
}

/// `heat run`'s bookkeeping for signals that come before its job exists. Pure, so it can be tested.
struct EarlySignals {
    /// Came while the job's pid and start time were unknown: passed on, in order, once they are known.
    private(set) var queued: [Int32] = []
    /// Already pending (held back) when the job was started, and passed on then: the copy this process gets
    /// once it lets them through is not passed on a second time.
    private(set) var sentEarly: Set<Int32> = []
    static let maxQueued = 32

    /// A signal arrived: whether to pass it on now.
    mutating func arrived(_ sig: Int32, jobKnown: Bool) -> Bool {
        if sentEarly.remove(sig) != nil { return false }
        guard jobKnown else {
            if queued.count < EarlySignals.maxQueued { queued.append(sig) }
            return false
        }
        return true
    }

    /// The job's pid and start time are known: what to pass on now. Signals pending since before the job was
    /// started go with `force` (whatever the terminal does: it can't have sent them to a job that didn't
    /// exist yet), then the queued ones.
    mutating func jobStarted(pendingBeforeSpawn: [Int32]) -> [(sig: Int32, force: Bool)] {
        sentEarly.formUnion(pendingBeforeSpawn)
        let out = pendingBeforeSpawn.map { (sig: $0, force: true) } + queued.map { (sig: $0, force: false) }
        queued = []
        return out
    }

    /// The job has ended: nothing more is passed on.
    mutating func jobEnded() { queued = [] }
}

/// Commands started with `heat run`: the supervisor registers itself, and the daemon
/// treats every process below it as project work.
struct Job {
    let pid: pid_t
    let start: UInt64
    let cmd: String
    let cwd: String
    /// When the supervisor last passed a signal on to the job (Ctrl-C, say) and woke it to act on it,
    /// in seconds since 1970. Older supervisors don't write it.
    var lastForward: Double? = nil

    /// After its supervisor passes a signal on, the guard doesn't pause the job again for this many
    /// seconds, so it can act on the signal (stop, say) instead of being frozen with it pending.
    static let holdOff = 3.0

    /// Within `holdOff` of the last signal passed on (either side of it, in case the clock was set back).
    func signalledRecently(now: Double) -> Bool {
        guard let t = lastForward, t.isFinite else { return false }
        return abs(now - t) < Job.holdOff
    }
}

enum Jobs {
    static func file(_ pid: pid_t) -> String { Paths.jobs + "/\(pid).json" }

    /// Write (or rewrite) the job's file whole: a reader never sees half of one. The fields older guards
    /// read (pid, start, cmd, cwd) keep their names; `lastForward` is only added.
    static func add(_ j: Job) {
        Paths.ensure()
        var o: [String: Any] = ["pid": j.pid, "start": j.start, "cmd": j.cmd, "cwd": j.cwd]
        if let t = j.lastForward, t.isFinite { o["lastForward"] = t }
        guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
        let tmp = Paths.jobs + "/.\(j.pid).json.tmp"   // not "*.json", so `list` never reads it
        guard (try? d.write(to: URL(fileURLWithPath: tmp))) != nil else { unlink(tmp); return }
        if rename(tmp, file(j.pid)) != 0 { unlink(tmp) }
    }

    static func remove(_ pid: pid_t) { unlink(file(pid)) }

    /// Remove a job file left by a supervisor that is gone, unless a new supervisor with the same pid
    /// has written its own file since it was read.
    static func removeIfStale(_ j: Job) {
        guard let d = FileManager.default.contents(atPath: file(j.pid)),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              (o["start"] as? NSNumber)?.uint64Value == j.start else { return }
        unlink(file(j.pid))
    }

    /// Every process below a live supervisor (pid and start both match). Reads only; never edits the registry.
    static func descendants(_ procs: [pid_t: Proc], _ jobs: [Job]) -> Set<pid_t> {
        var kids: [pid_t: [pid_t]] = [:]
        for p in procs.values { kids[p.ppid, default: []].append(p.pid) }
        var out = Set<pid_t>()
        for job in jobs {
            guard let sup = procs[job.pid], sup.start == job.start else { continue }
            var stack = kids[sup.pid] ?? []
            while let pid = stack.popLast() {
                if out.insert(pid).inserted { stack += kids[pid] ?? [] }
            }
        }
        return out
    }

    static func list() -> [Job] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: Paths.jobs)) ?? []
        return names.compactMap { n in n.hasSuffix(".json") ? read(path: Paths.jobs + "/" + n) : nil }
    }

    /// One supervisor's job file, read now.
    static func read(_ pid: pid_t) -> Job? { read(path: file(pid)) }

    private static func read(path: String) -> Job? {
        guard let d = FileManager.default.contents(atPath: path),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              let pid = (o["pid"] as? NSNumber)?.int32Value,
              let start = (o["start"] as? NSNumber)?.uint64Value else { return nil }
        return Job(pid: pid, start: start, cmd: o["cmd"] as? String ?? "", cwd: o["cwd"] as? String ?? "",
                   lastForward: (o["lastForward"] as? NSNumber)?.doubleValue)
    }

    /// The live job (from `jobs`) that `pid` runs under, if any: its nearest `heat run` supervisor.
    static func owner(of pid: pid_t, _ procs: [pid_t: Proc], _ jobs: [Job]) -> Job? {
        var byPid: [pid_t: Job] = [:]
        for j in jobs where procs[j.pid]?.start == j.start { byPid[j.pid] = j }
        var up = procs[pid]?.ppid ?? 0
        for _ in 0..<64 {
            guard up > 1, let p = procs[up] else { return nil }
            if let j = byPid[up] { return j }
            up = p.ppid
        }
        return nil
    }

    /// Whether the `heat run` supervisor of `pid` passed a signal on within `Job.holdOff` of `now`, from its
    /// file as it is now (`jobs`, read earlier in the check, only says which supervisor that is). Asked just
    /// before pausing such a job, so a Ctrl-C passed on a moment ago isn't left pending in a frozen job.
    static func signalledJustNow(_ pid: pid_t, procs: [pid_t: Proc], jobs: [Job], now: Double) -> Bool {
        guard let owner = owner(of: pid, procs, jobs), let fresh = read(owner.pid), fresh.start == owner.start else { return false }
        return fresh.signalledRecently(now: now)
    }
}
