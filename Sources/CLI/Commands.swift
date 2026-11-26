import Foundation

/// `heat run CMD...`: start a command so the guard can pause it cleanly.
/// This process stays in front as a small supervisor; the guard freezes only the processes below it, so
/// your shell never sees the job "suspend". Signals sent to the supervisor (Ctrl-C, Ctrl-\, kill, the
/// terminal closing) are passed on to the job, which is woken first if it is paused, and the guard leaves
/// it running for a few seconds so it can act on them. When the job ends, the supervisor ends the same
/// way: with its exit code, or killed by the same signal, so a script running it in a loop sees Ctrl-C
/// (a core-dumping signal, such as Ctrl-\, gives the exit code 128 + it instead: no crash report for heat).
enum Runner {
    /// The signals passed on to the job.
    static let forwarded: [Int32] = [SIGINT, SIGQUIT, SIGTERM, SIGHUP]

    /// Guards `child`, `childStart`, `childExited`, `early` and `job` between the main thread (which
    /// starts and waits for the job) and the thread that passes signals on.
    private static let lock = NSLock()
    private static var child: pid_t = 0
    /// The job's start time: checked before each signal, like every signal the guard sends.
    private static var childStart: UInt64?
    /// Set once the job has ended: from then on nothing is sent to its pid.
    private static var childExited = false
    /// Signals that came before the job existed or before its pid and start time were known.
    private static var early = EarlySignals()
    private static var job: Job?

    static func run(_ given: [String]) -> Never {
        var argv = given
        if argv.first == "--" { argv.removeFirst() }
        guard !argv.isEmpty else { eprint("usage: heat run CMD [ARGS...]"); exit(2) }

        if let s = Status.liveState() {
            if (s["level"] as? Int ?? 0) >= 2 {
                eprint("heat: the Mac is too hot (\(s["reason"] as? String ?? "")); waiting for it to cool before starting...")
                while let s2 = Status.liveState(), (s2["level"] as? Int ?? 0) >= 2 { sleep(10) }
            }
        } else {
            eprint("heat: the guard isn't running, so this job won't be watched. Start it with `heat install`.")
        }

        let me = getpid()
        guard let mine = Procs.get(me) else { eprint("heat: can't read my own process info"); exit(1) }

        // Handlers go in before the job starts; the signals are held back until its pid is known, then
        // passed on. A signal that was ignored when heat run started (say, hang-ups under nohup) stays
        // ignored, by this process and by the job, as it would be without heat run.
        let handled = forwarded.filter { !isIgnored($0) }
        var block = sigset_t(), entryMask = sigset_t()
        sigemptyset(&block)
        for sig in handled { sigaddset(&block, sig) }
        pthread_sigmask(SIG_BLOCK, &block, &entryMask)
        // Its thread starts with them blocked, so only the main thread runs the handler. Without it they
        // keep their usual effect rather than being caught and lost.
        if startForwarding() { for sig in handled { catchSignal(sig) } }

        let j = Job(pid: me, start: mine.start, cmd: argv.joined(separator: " "), cwd: FileManager.default.currentDirectoryPath)
        job = j
        Jobs.add(j)

        var cargs: [UnsafeMutablePointer<CChar>?] = argv.map { strdup($0) }
        cargs.append(nil)
        var attr: posix_spawnattr_t? = nil
        posix_spawnattr_init(&attr)
        posix_spawnattr_setsigmask(&attr, &entryMask)   // the job starts with the signal mask heat run had
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSIGMASK))
        // Signals held back so far reached this process before the job existed (a Ctrl-C typed while heat run
        // was starting, say): the terminal couldn't have sent them to the job, so they go on whatever it does.
        var waiting = sigset_t()
        sigpending(&waiting)
        let pendingBeforeSpawn = handled.filter { sigismember(&waiting, $0) == 1 }
        var pid: pid_t = 0
        let rc = posix_spawnp(&pid, argv[0], nil, &attr, cargs, environ)
        posix_spawnattr_destroy(&attr)
        guard rc == 0 else {
            Jobs.remove(me)
            eprint("heat: can't run \(argv[0]): \(String(cString: strerror(rc)))")
            exit(127)
        }
        // Its start time, read again for up to a second if the first read fails (it is our child, so its
        // pid can't be reused until we collect it; a start that can't be read means no signal is sent).
        var start = Procs.get(pid)?.start
        var tries = 0
        while start == nil && tries < 100 {
            usleep(10_000)
            tries += 1
            start = Procs.get(pid)?.start
        }
        lock.lock()
        child = pid
        childStart = start
        if start != nil {   // what came before now goes on, in order
            for s in early.jobStarted(pendingBeforeSpawn: pendingBeforeSpawn) { forward(s.sig, force: s.force) }
        }
        lock.unlock()
        pthread_sigmask(SIG_SETMASK, &entryMask, nil)   // anything held back meanwhile is passed on now

        let (code, signal) = waitForJob(pid)
        Jobs.remove(me)
        // Die by the job's signal so a calling script sees it (bash stops a loop on Ctrl-C), except a
        // core-dumping one: macOS would file a crash report against heat. Its exit code is the same.
        if ChildWait.raisesOnDeath(signal) { die(by: signal) }
        exit(code)
    }

    /// The job's exit code (its own, or 128 + the signal that ended it) and that signal (0 if none);
    /// code 1 (with a message) if it can't be read.
    private static func waitForJob(_ pid: pid_t) -> (code: Int32, signal: Int32) {
        let r = ChildWait.exitCode(pid)
        lock.lock()
        childExited = true
        early.jobEnded()
        lock.unlock()
        if let code = r.code { return (code, r.signal) }
        eprint("heat: the job (pid \(pid)) has ended, but its exit status couldn't be read (\(String(cString: strerror(r.error)))); exiting with 1")
        return (1, 0)
    }

    /// End this process with the signal that ended the job, as if it had been the job: its usual action
    /// restored, unblocked, then raised. Only if that doesn't end it: exit with 128 + the signal.
    private static func die(by sig: Int32) -> Never {
        fflush(nil)
        var sa = sigaction()
        sa.__sigaction_u.__sa_handler = SIG_DFL
        sigemptyset(&sa.sa_mask)
        sa.sa_flags = 0
        sigaction(sig, &sa, nil)
        var set = sigset_t()
        sigemptyset(&set)
        sigaddset(&set, sig)
        pthread_sigmask(SIG_UNBLOCK, &set, nil)
        raise(sig)
        exit(128 + sig)
    }

    private static func isIgnored(_ sig: Int32) -> Bool {
        var old = sigaction()
        guard sigaction(sig, nil, &old) == 0 else { return false }
        return unsafeBitCast(old.__sigaction_u.__sa_handler, to: Int.self) == unsafeBitCast(SIG_IGN, to: Int.self)
    }

    private static func catchSignal(_ sig: Int32) {
        var sa = sigaction()
        sa.__sigaction_u.__sa_handler = onSignal
        sa.sa_flags = SA_RESTART
        sigemptyset(&sa.sa_mask)
        sigaction(sig, &sa, nil)
    }

    /// The handler only writes the signal's number to a pipe (all a signal handler may safely do); a thread
    /// reads it and does the work.
    private static func startForwarding() -> Bool {
        var fds: [Int32] = [-1, -1]
        guard pipe(&fds) == 0 else { return false }
        for fd in fds { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }   // not inherited by the job
        _ = fcntl(fds[1], F_SETFL, O_NONBLOCK)                  // a full pipe drops a signal rather than hang
        forwardPipe = fds[1]
        let reader = fds[0]
        Thread {
            var b: UInt8 = 0
            while true {
                let n = read(reader, &b, 1)
                if n == 1 { passOn(Int32(b)) } else if n < 0 && errno == EINTR { continue } else { return }
            }
        }.start()
        return true
    }

    /// Pass a signal on, or keep it until the job's pid and start time are known.
    private static func passOn(_ sig: Int32) {
        lock.lock()
        defer { lock.unlock() }
        guard !childExited else { return }
        if early.arrived(sig, jobKnown: child > 0 && childStart != nil) { forward(sig, force: false) }
    }

    /// Tell the guard first (so it doesn't pause the job again while it acts on the signal), then pass the
    /// signal on and wake the job and everything below it. `force`: send it even if the terminal already
    /// sent it to the job's process group. Called with `lock` held.
    private static func forward(_ sig: Int32, force: Bool) {
        guard child > 0, !childExited, let start = childStart, var j = job else { return }
        j.lastForward = Date().timeIntervalSince1970
        Jobs.add(j)
        job = j
        if Procs.get(child)?.start == start {   // still the job, not a reused pid
            if force || sig == SIGTERM || !terminalDelivered(to: child) { kill(child, sig) }
            kill(child, SIGCONT)
        }
        let procs = Procs.scan()
        for pid in Jobs.descendants(procs, [j]) where pid != child {
            if let p = procs[pid], p.stopped { Procs.thaw(pid, start: p.start) }   // checks the start time
        }
    }

    /// A terminal sends Ctrl-C, Ctrl-\ and hang-ups to its whole foreground process group. When the job is
    /// in that group it already has the signal, and a second copy could turn "stop gracefully" into "stop now".
    private static func terminalDelivered(to pid: pid_t) -> Bool {
        let fd = open("/dev/tty", O_RDONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return false }   // no terminal: the signal came from a process
        defer { close(fd) }
        let foreground = tcgetpgrp(fd)
        return foreground > 0 && getpgid(pid) == foreground
    }
}

/// Write end of `heat run`'s signal pipe (set before any handler is installed).
private var forwardPipe: Int32 = -1

private let onSignal: @convention(c) (Int32) -> Void = { sig in
    let saved = errno
    var b = UInt8(truncatingIfNeeded: sig)
    _ = write(forwardPipe, &b, 1)
    errno = saved
}

enum Setup {
    @discardableResult
    static func launchctl(_ args: String...) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return -1 }
        p.waitUntilExit()
        return p.terminationStatus
    }

    /// The launchd agent's settings (see `LaunchAgent`).
    static var plist: String { LaunchAgent.plist() }

    static func install() {
        let fm = FileManager.default
        Paths.ensure()
        try? fm.createDirectory(atPath: Paths.binDir, withIntermediateDirectories: true)
        guard let exe = Bundle.main.executablePath else { eprint("heat: can't find my own binary"); exit(1) }
        let src = URL(fileURLWithPath: exe).resolvingSymlinksInPath().path
        if src != Paths.bin {
            let tmp = Paths.bin + ".new"
            unlink(tmp)
            do { try fm.copyItem(atPath: src, toPath: tmp) } catch { eprint("heat: copy failed: \(error)"); exit(1) }
            guard rename(tmp, Paths.bin) == 0 else { eprint("heat: couldn't place \(Paths.bin)"); exit(1) }
        }
        if !fm.fileExists(atPath: Paths.config) {
            try? Config().asJSON.write(toFile: Paths.config, atomically: true, encoding: .utf8)
        }

        try? fm.createDirectory(atPath: (Paths.link as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let existing = try? fm.destinationOfSymbolicLink(atPath: Paths.link)
        if existing == nil && !fm.fileExists(atPath: Paths.link) {
            try? fm.createSymbolicLink(atPath: Paths.link, withDestinationPath: Paths.bin)
        } else if existing != Paths.bin {
            eprint("heat: \(Paths.link) already exists and isn't this tool; left it alone")
        }

        try? fm.createDirectory(atPath: (Paths.agentPlist as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        do { try plist.write(toFile: Paths.agentPlist, atomically: true, encoding: .utf8) }
        catch { eprint("heat: couldn't write \(Paths.agentPlist): \(error)"); exit(1) }
        let domain = "gui/\(getuid())"
        launchctl("bootout", "\(domain)/\(Paths.agentLabel)")   // restart if already loaded
        let started = Date().timeIntervalSince1970
        var rc: Int32 = -1
        for _ in 0..<6 {
            rc = launchctl("bootstrap", domain, Paths.agentPlist)
            if rc == 0 { break }
            usleep(500_000)
        }
        guard rc == 0 else { eprint("heat: launchctl bootstrap failed (code \(rc))"); exit(1) }
        // The new guard may wait up to 10 s for the old one to let go, then checks in within 2 s.
        var waited = 0
        while !checkedIn(since: started) && waited < 80 { usleep(250_000); waited += 1 }
        guard checkedIn(since: started) else {
            eprint("heat: the guard was registered but never checked in. See \(Paths.root)/daemon.err and \(Paths.events).")
            exit(1)
        }
        print("Installed. The guard is running now and will start at every login.\n")
        Status.show()
    }

    /// A live guard (one that records its start time, so this version) has reported since `since`.
    private static func checkedIn(since: Double) -> Bool {
        guard let g = GuardState.load(), g.running, g.daemonStart != nil, let last = g.lastCheck else { return false }
        return last >= since - 1
    }

    /// Stop the guard (launchd sends it TERM, and it releases what it holds as it stops), remove it from
    /// login, then make sure nothing is left held: a guard that was killed or crashed for the last time
    /// never released its holds, so the same release pass a starting guard makes is made here.
    static func uninstall() -> Never {
        launchctl("bootout", "gui/\(getuid())/\(Paths.agentLabel)")
        unlink(Paths.agentPlist)
        if (try? FileManager.default.destinationOfSymbolicLink(atPath: Paths.link)) == Paths.bin { unlink(Paths.link) }
        print("Stopped the guard and removed it from login.")
        let ok = releaseHeld(wait: 10)
        print("Logs and settings are still in \(Paths.root) (delete with: rm -rf \(Paths.root))")
        exit(ok ? 0 : 1)
    }

    /// The release pass of `heat uninstall`, also run alone as `heat release-held [SECONDS]` (which leaves
    /// launchd alone, so it can be tried with a private HEAT_HOME). Waits up to `wait` seconds for a guard
    /// that is still stopping to let go of daemon.lock, never acting while a guard runs. True when
    /// held.json ends up empty.
    @discardableResult
    static func releaseHeld(wait: Double) -> Bool {
        guard FileManager.default.fileExists(atPath: Paths.root) else {
            print("Released everything it had slowed or paused.")   // no guard has ever run here
            return true
        }
        switch GuardLock.take(wait: wait) {
        case .cantOpen:
            eprint("heat: can't open \(Paths.lock), so held.json wasn't checked; run this again to retry")
            return false
        case .busy:
            let pid = GuardState.load().map { " (pid \($0.pid))" } ?? ""
            eprint("heat: a guard is still running for \(tilde(Paths.root))\(pid); it releases what it holds when it stops. "
                   + "Nothing was changed; run this again once it has stopped.")
            return false
        case .taken(let fd):
            defer { close(fd) }
            let r = Release.leftovers()
            if let w = r.unreadable { EventLog.append("warning: " + w) }
            if r.released > 0 { EventLog.append("released \(r.released) process(es) a stopped guard had left held") }
            if !r.kept.isEmpty { EventLog.append("warning: couldn't release \(r.kept.count) process(es) a stopped guard had left held") }
            for line in Release.summary(r) { print(line) }
            return r.kept.isEmpty
        }
    }

    static func snooze(_ arg: String?) {
        let cfg = Config.load()
        guard let minutes = Snooze.minutes(arg) else {
            eprint("usage: heat snooze [MINUTES|off]   (at most \(Int(Snooze.maxMinutes)) minutes, a day)")
            exit(2)
        }
        Snooze.set(minutes: minutes)
        let now = Requests.wake()   // a current guard acts within a second; an older one at its next check
        if minutes == 0 {
            print("Snooze off: the guard is acting again.")
            return
        }
        let capped = arg.flatMap { Double($0) }.map { $0 > Snooze.maxMinutes } ?? false
        let when = now ? "now" : "at the next check (within \(Int(cfg.intervalSeconds)) s)"
        print("Snoozed for \(duration(minutes))\(capped ? " (the longest snooze is a day)" : ""). Anything slowed or paused " +
              "for heat is released \(when); anything you paused or slowed yourself stays that way. Temperatures are still " +
              "logged. End early with `heat snooze off`.")
    }
}

/// `heat pause|slow|resume PID` and `heat exclude|include NAME`.
enum Control {
    static func process(_ action: String, _ arg: String?) {
        guard let arg, let pid = pid_t(arg), pid > 1 else { eprint("usage: heat \(action) PID"); exit(2) }
        guard let id = Requests.send(action, pid: pid) else { exit(1) }
        guard let answer = Requests.outcome(id, timeout: 3) else {
            print("Asked the guard to \(action) process \(pid); it hasn't answered yet and will act at its next check.")
            return
        }
        if answer.ok { print(answer.text) } else { eprint("heat: " + answer.text); exit(1) }
    }

    static func name(_ action: String, _ arg: String?) {
        guard let arg, !arg.isEmpty else { eprint("usage: heat \(action) NAME   (the process name, as `heat snapshot` shows it)"); exit(2) }
        let r = Config.editIgnoreNames(arg, add: action == "exclude")
        guard r.ok else { eprint("heat: " + r.message); exit(1) }
        print(r.message)
        Requests.wake()   // the guard also notices the change by itself
    }
}
