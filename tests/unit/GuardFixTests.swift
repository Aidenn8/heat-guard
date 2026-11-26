import Foundation

// Real-time power from the SMC, pauses on macOS's word alone, terminals started with options, and the
// smaller guard fixes that came with them.

// MARK: power

/// The parameter block must match C's SMCKeyData_t byte for byte (80 bytes, with the padding after
/// vers.release and after keyInfo.attr), or the SMC reads the wrong fields.
func smcParamIs80Bytes() {
    typealias P = SMC.Param
    let at = { (k: PartialKeyPath<P>) in MemoryLayout<P>.offset(of: k) ?? -1 }
    check(MemoryLayout<P>.size == 80 && at(\P.key) == 0 && at(\P.vers) == 4 && at(\P.vers.release) == 8
          && at(\P.pLimit) == 12 && at(\P.keyInfo.dataSize) == 28 && at(\P.keyInfo.dataType) == 32
          && at(\P.keyInfo.attr) == 36 && at(\P.result) == 40 && at(\P.status) == 41 && at(\P.data8) == 42
          && at(\P.data32) == 44 && at(\P.bytes) == 48, "smcParamIs80Bytes")
}

/// Keys and types are four ASCII characters packed big-end first.
func smcFourCC() {
    check(SMC.fourCC("PSTR") == 0x5053_5452 && SMC.fourCC("flt ") == 0x666C_7420
          && SMC.fourCC("PST") == nil && SMC.fourCC("PSTRS") == nil && SMC.fourCC("PSTé") == nil, "smcFourCC")
}

/// An unknown or malformed key, or one that isn't a float, gives nil and never crashes. (On a Mac with
/// an SMC, the whole-Mac power key reads as a sane number.)
func smcUnknownKeyIsNil() {
    let unknown = SMC.float("ZZZZ"), short = SMC.float("PS"), empty = SMC.float(""), notFloat = SMC.float("#KEY")
    let system = SMC.float("PSTR")
    check(unknown == nil && short == nil && empty == nil && notFloat == nil
          && (system == nil || (system!.isFinite && system! > 0 && system! < 1000)), "smcUnknownKeyIsNil")
}

/// The SMC's real-time figure wins; a missing, zero or broken one falls back to the battery's (slow) one.
func powerPrefersSMC() {
    check(Power.systemW(smc: 6.98, telemetry: 5) == Double(Float(6.98)) && Power.systemW(smc: 0, telemetry: 5) == 5
          && Power.systemW(smc: .nan, telemetry: 5) == 5 && Power.systemW(smc: .infinity, telemetry: 5) == 5
          && Power.systemW(smc: -3, telemetry: nil) == nil && Power.systemW(smc: nil, telemetry: 11.4) == 11.4
          && Power.watts(-1.5) == -1.5 && Power.watts(.nan) == nil && Power.watts(nil) == nil, "powerPrefersSMC")
}

// MARK: levels

/// "Trapping" from macOS pauses only with heat to back it (chip at pressureChipMin or battery at
/// batteryCalm); "sleeping" pauses on its own.
func pressureNeedsHeat() {
    let cfg = Config()
    func call(_ p: Int, chip: Double?, battery: Double?, streak: Int = 2) -> LevelRule.Call {
        LevelRule.call(battery: battery, chip: chip, pressure: p, pressureStreak: streak, chipStreak: 0, cfg: cfg)
    }
    let cool = call(3, chip: 44, battery: 30.3)
    let hotChip = call(3, chip: 90, battery: 30.3)
    let warmBattery = call(3, chip: 44, battery: 35.5)
    let sleeping = call(4, chip: 44, battery: 30.3, streak: 1)
    let once = call(3, chip: 90, battery: 30.3, streak: 1)
    let blind = call(3, chip: nil, battery: nil)
    check(cfg.pressureChipMin == 85 && cool.want != 2 && cool.unconfirmedPressure && cool.stay < 2
          && hotChip.want == 2 && !hotChip.unconfirmedPressure && warmBattery.want == 2 && sleeping.want == 2
          && once.want != 2 && !once.unconfirmedPressure && blind.want == 2
          && LevelRule.unconfirmedNote(chip: 44, battery: 30.3)
             == "warning: macOS reports heavy throttling, but nothing here is hot (chip 44 °C, battery 30.3 °C), so nothing was paused",
          "pressureNeedsHeat")
}

/// A pause that heat-backed pressure started holds while macOS keeps reporting it, even once the paused
/// jobs have let the chip cool (otherwise: about 60 s paused, 20 s running, over and over); it ends by the
/// usual step-down once the pressure drops. The "nothing here is hot" warning is only given when true.
func pressurePauseHoldsWhileThrottled() {
    let cfg = Config()
    func run(_ readings: [(pressure: Int, chip: Double)], remember: Bool) -> [Int] {
        var level = 0, streak = 0, since = 0.0, held = false
        var out: [Int] = []
        for (i, r) in readings.enumerated() {
            let t = Double(i + 1) * 20
            streak = r.pressure >= cfg.pressurePause ? streak + 1 : 0
            let call = LevelRule.call(battery: 30, chip: r.chip, pressure: r.pressure, pressureStreak: streak, chipStreak: 0,
                                      heldOnPressure: remember && held, cfg: cfg)
            let next = LevelRule.next(level: level, want: call.want, stay: call.stay, heldFor: t - since, interval: 20,
                                      unknown: false, snoozed: false)
            held = LevelRule.holdsOnPressure(next: next, call: call, before: held)
            if next != level { (level, since) = (next, t) }
            out.append(level)
        }
        return out
    }
    let hot = [(pressure: 3, chip: 90.0), (pressure: 3, chip: 90.0)]
    let throttledCool = Array(repeating: (pressure: 3, chip: 60.0), count: 12)
    let eased = Array(repeating: (pressure: 1, chip: 60.0), count: 6)
    let levels = run(hot + throttledCool + eased, remember: true)
    let forgetful = run(hot + throttledCool, remember: false)
    let held = LevelRule.call(battery: 30, chip: 60, pressure: 3, pressureStreak: 9, chipStreak: 0, heldOnPressure: true, cfg: cfg)
    let cool = LevelRule.call(battery: 30, chip: 44, pressure: 3, pressureStreak: 2, chipStreak: 0, cfg: cfg)
    check(levels[1] == 2 && levels[1..<14].allSatisfy { $0 == 2 } && levels.last == 0
          && forgetful.dropFirst(2).contains(0)   // the cycle this prevents
          && !held.unconfirmedPressure && held.stay == 2
          && LevelRule.notesUnconfirmed(cool, next: 0, snoozed: false) && !LevelRule.notesUnconfirmed(cool, next: 2, snoozed: false)
          && !LevelRule.notesUnconfirmed(cool, next: 0, snoozed: true) && !LevelRule.notesUnconfirmed(held, next: 2, snoozed: false),
          "pressurePauseHoldsWhileThrottled")
}

/// `pressureChipMin` is read from the settings and clamped like the other chip limits.
func configPressureChipMin() {
    writeConfig(#"{"pressureChipMin":1e9}"#)
    let high = Config.load().pressureChipMin
    writeConfig(#"{"pressureChipMin":10}"#)
    let low = Config.load().pressureChipMin
    writeConfig(#"{"pressureChipMin":90.5}"#)
    let mid = Config.load().pressureChipMin
    unlink(Paths.config)
    check(high == 130 && low == 50 && mid == 90.5 && Config().asJSON.contains("\"pressureChipMin\" : 85"),
          "configPressureChipMin")
}

/// Up at once; down only once clearly cooler and never sooner than 3 checks; held on an unknown reading;
/// snoozed means 0.
func levelStepsDownSlowly() {
    func next(_ level: Int, want: Int, stay: Int, heldFor: Double, unknown: Bool = false, snoozed: Bool = false) -> Int {
        LevelRule.next(level: level, want: want, stay: stay, heldFor: heldFor, interval: 20, unknown: unknown, snoozed: snoozed)
    }
    check(next(0, want: 2, stay: 0, heldFor: 1) == 2 && next(2, want: 0, stay: 0, heldFor: 30) == 2
          && next(2, want: 0, stay: 1, heldFor: 60) == 1 && next(2, want: 0, stay: 0, heldFor: 60) == 0
          && next(2, want: 0, stay: 0, heldFor: 600, unknown: true) == 2 && next(2, want: 2, stay: 2, heldFor: 1, snoozed: true) == 0,
          "levelStepsDownSlowly")
}

// MARK: terminals

/// A shell you type into, even when it was started with options that take a value (VS Code's terminal
/// runs `bash --init-file FILE`): those values are not script files.
func interactiveShellSkipsOptionValues() {
    func shell(_ args: [String], tty: Bool = true) -> Proc {
        let name = (args[0] as NSString).lastPathComponent.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return fakeProc(310, 1, name, exe: "/bin/" + name, args: args, tty: tty)
    }
    let interactive = [["bash", "--init-file", "/x/shellIntegration.sh"], ["bash", "-o", "vi"], ["zsh", "-i"], ["-zsh"],
                       ["/bin/zsh", "-fi"], ["bash", "--rcfile", "/x/rc", "-i"], ["bash", "-O", "extglob"],
                       ["zsh", "+o", "nomatch"], ["zsh", "--emulate", "sh"], ["sh", "-s"], ["bash", "--login"],
                       ["fish", "--init-command", "source /x/shellIntegration.fish"], ["fish", "-C", "source /x/i.fish"],
                       ["fish", "--init-command=source /x/i.fish"],
                       // -i turns job control on: the shell takes the terminal back when a child stops
                       ["zsh", "-i", "-c", "x"], ["bash", "-i", "script.sh"], ["bash", "-ic", "x"]]
    let notInteractive = [["bash", "run.sh"], ["bash", "-c", "x"], ["bash", "-lc", "x"], ["zsh", "+i", "-c", "x"],
                          ["bash", "--init-file", "/x/rc", "run.sh"], ["bash", "-o", "vi", "run.sh"],
                          ["fish", "--command", "make"], ["fish", "--command=make"], ["bash", "-C", "run.sh"]]
    let wrong = interactive.filter { !Classifier.isInteractiveShell(shell($0)) }
        + notInteractive.filter { Classifier.isInteractiveShell(shell($0)) }
    if !wrong.isEmpty { print("      misread: \(wrong)") }
    check(wrong.isEmpty && !Classifier.isInteractiveShell(shell(["bash", "-o", "vi"], tty: false))
          && Classifier.runsScript(["zsh", "--emulate", "sh", "serve.sh"]) && !Classifier.runsScript(["zsh", "--emulate", "sh"]),
          "interactiveShellSkipsOptionValues")
}

/// A shell counts as one you type into only while its standard input is the terminal: `cmd | bash -s`,
/// `cmd | bash` and `bash --init-file F < file` read a pipe or a file, not you. If that can't be read, the
/// arguments decide (the safe side); a login shell and `-i` (job control) count whatever fd 0 is.
func shellReadingAPipeIsNotInteractive() {
    func shell(_ args: [String], stdin: Bool?) -> Proc {
        var p = fakeProc(340, 1, "bash", exe: "/bin/bash", args: args, tty: true)
        p.stdinTTY = stdin
        return p
    }
    let piped = [["bash", "-s"], ["bash"], ["bash", "--init-file", "/x/rc"], ["sh", "-s", "a"]]
    let stillInteractive = [["-zsh"], ["bash", "-i"], ["zsh", "-i", "-c", "x"]]
    let typed = fakeProc(341, 340, "python3", args: ["python3", "train.py"], cwd: proj, tty: true)
    var pipedBash = fakeProc(340, 1, "bash", exe: "/bin/bash", args: ["bash", "-s"], tty: true)
    pipedBash.stdinTTY = false
    let c = classifier([pipedBash, typed], [341: 90])
    check(piped.allSatisfy { !Classifier.isInteractiveShell(shell($0, stdin: false)) }
          && piped.allSatisfy { Classifier.isInteractiveShell(shell($0, stdin: nil)) && Classifier.isInteractiveShell(shell($0, stdin: true)) }
          && stillInteractive.allSatisfy { Classifier.isInteractiveShell(shell($0, stdin: false)) }
          && c.pauseBlocker(341) == nil && c.verdict(341).canPause, "shellReadingAPipeIsNotInteractive")
}

/// What fd 0 of a process is: a pipe or /dev/null is not a terminal; a process that can't be read gives nil.
func procsStdinIsTerminal() {
    func spawnSleep(stdin path: String?) -> pid_t {
        var actions: posix_spawn_file_actions_t? = nil
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        var fds: [Int32] = [-1, -1]
        if let path {
            posix_spawn_file_actions_addopen(&actions, 0, path, O_RDONLY, 0)
        } else {
            _ = pipe(&fds)
            posix_spawn_file_actions_adddup2(&actions, fds[0], 0)
        }
        var pid: pid_t = 0
        let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
        posix_spawn(&pid, "/bin/sleep", &actions, nil, argv, environ)
        if path == nil { close(fds[0]); close(fds[1]) }
        return pid
    }
    let piped = spawnSleep(stdin: nil), null = spawnSleep(stdin: "/dev/null")
    usleep(100_000)
    let a = Procs.stdinIsTerminal(piped), b = Procs.stdinIsTerminal(null)
    for pid in [piped, null] { kill(pid, SIGKILL); var st: Int32 = 0; waitpid(pid, &st, 0) }
    check(a == false && b == false && Procs.stdinIsTerminal(1) == nil && Procs.stdinIsTerminal(-5) == nil, "procsStdinIsTerminal")
}

/// A job typed into such a terminal may be slowed but never paused.
func typedIntoInitFileTerminalCantPause() {
    let bash = fakeProc(320, 1, "bash", exe: "/bin/bash", args: ["/bin/bash", "--init-file", "/x/shellIntegration.sh"], tty: true)
    let typed = fakeProc(321, 320, "python3", args: ["python3", "train.py"], cwd: proj, tty: true)
    let c = classifier([bash, typed], [321: 90])
    check(c.isProject(321) == proj && c.pauseBlocker(321) != nil && !c.verdict(321).canPause,
          "typedIntoInitFileTerminalCantPause")
}

// MARK: heat run

/// The job's death signal is reported too, so `heat run` can die the same way.
func childWaitReportsTheSignal() {
    func run(_ script: String) -> (code: Int32?, signal: Int32) {
        var pid: pid_t = 0
        let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sh"), strdup("-c"), strdup(script), nil]
        var attr: posix_spawnattr_t? = nil
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        var all = sigset_t()
        sigfillset(&all)
        posix_spawnattr_setsigdefault(&attr, &all)   // whatever this test was started with, signals act normally
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSIGDEF))
        guard posix_spawn(&pid, "/bin/sh", nil, &attr, argv, environ) == 0 else { return (nil, -1) }
        let r = ChildWait.exitCode(pid)
        return (r.code, r.signal)
    }
    let term = run("kill -TERM $$"), interrupted = run("kill -INT $$"), seven = run("exit 7")
    check(term.code == 143 && term.signal == SIGTERM && interrupted.signal == SIGINT && interrupted.code == 130
          && seven.code == 7 && seven.signal == 0, "childWaitReportsTheSignal")
}

/// `heat run` dies by its job's signal, except a core-dumping one (Ctrl-\, abort, crash): then it exits
/// 128 + the signal, so macOS files no crash report against heat.
func supervisorRaisesOnlyNonCoreSignals() {
    let core: [Int32] = [SIGQUIT, SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGSYS, SIGTRAP, SIGEMT]
    let plain: [Int32] = [SIGINT, SIGTERM, SIGHUP, SIGPIPE, SIGKILL, SIGUSR1, SIGALRM]
    check(core.allSatisfy { !ChildWait.raisesOnDeath($0) } && plain.allSatisfy { ChildWait.raisesOnDeath($0) },
          "supervisorRaisesOnlyNonCoreSignals")
}

/// Signals that come before `heat run`'s job exists: those already pending when it is started are passed on
/// at once, whatever the terminal did (it can't have reached a job that didn't exist), and not again when
/// they are delivered; those that come before its pid and start are known wait, in order (at most 32).
func earlySignalsPassedOnOnce() {
    var e = EarlySignals()
    let queuedTerm = e.arrived(SIGTERM, jobKnown: false)
    let started = e.jobStarted(pendingBeforeSpawn: [SIGINT])
    let deliveredCopy = e.arrived(SIGINT, jobKnown: true)
    let fresh = e.arrived(SIGINT, jobKnown: true)
    let hup = e.arrived(SIGHUP, jobKnown: true)
    var full = EarlySignals()
    for _ in 0..<40 { _ = full.arrived(SIGTERM, jobKnown: false) }
    let ok = !queuedTerm && started.map(\.sig) == [SIGINT, SIGTERM] && started.map(\.force) == [true, false]
        && !deliveredCopy && fresh && hup && e.queued.isEmpty && full.queued.count == 32
    check(ok, "earlySignalsPassedOnOnce")
}

/// Just before a `heat run` job is paused, its supervisor's file is read again: a signal passed on since
/// the check began (a moment ago, by another process) means no pause for now.
func jobSignalledIsReadAfresh() {
    let sup = fakeProc(4300, 1, "heat", args: ["heat", "run", "make"], cwd: "/tmp")
    let child = fakeProc(4301, 4300, "make", cwd: "/tmp"), grandchild = fakeProc(4302, 4301, "cc", cwd: "/tmp")
    let other = fakeProc(4303, 1, "cc", cwd: "/tmp")
    let procs = table([sup, child, grandchild, other])
    let job = Job(pid: 4300, start: sup.start, cmd: "make", cwd: "/tmp")
    Jobs.add(job)
    let listed = Jobs.list()   // read before the signal, as the check does
    let now = Date().timeIntervalSince1970
    let before = Jobs.signalledJustNow(4302, procs: procs, jobs: listed, now: now)
    var signalled = job
    signalled.lastForward = now - 1
    Jobs.add(signalled)
    let after = Jobs.signalledJustNow(4302, procs: procs, jobs: listed, now: now)
    let unrelated = Jobs.signalledJustNow(4303, procs: procs, jobs: listed, now: now)
    let later = Jobs.signalledJustNow(4302, procs: procs, jobs: listed, now: now + 5)
    Jobs.add(Job(pid: 4300, start: sup.start + 9, cmd: "make", cwd: "/tmp", lastForward: now))   // a new supervisor, same pid
    let otherRun = Jobs.signalledJustNow(4302, procs: procs, jobs: listed, now: now)
    Jobs.remove(4300)
    check(!before && after && !unrelated && !later && !otherRun, "jobSignalledIsReadAfresh")
}

// MARK: files

/// An unreadable file is moved aside under a name with the time, and never replaces one moved aside before.
func setAsideNeverOverwrites() {
    let path = tmp + "/held-test.json"
    let when = Date(timeIntervalSince1970: 1_795_700_000)
    try? "first".write(toFile: path, atomically: true, encoding: .utf8)
    let a = setAside(path, now: when)
    try? "second".write(toFile: path, atomically: true, encoding: .utf8)
    let b = setAside(path, now: when)
    let first = a.flatMap { try? String(contentsOfFile: $0) }, second = b.flatMap { try? String(contentsOfFile: $0) }
    let missing = setAside(tmp + "/no-such-file", now: when)
    [a, b].compactMap { $0 }.forEach { unlink($0) }
    check(a == path + ".unreadable-1795700000" && b != nil && b != a && first == "first" && second == "second"
          && !FileManager.default.fileExists(atPath: path) && missing == nil, "setAsideNeverOverwrites")
}

// MARK: classify cost

/// The protection rules are worked out once per check: a classifier rebuilt for new holds reuses them
/// (here: heat's own pid, which is not kept anywhere else, stays protected).
func classifierWithHeldReusesProtection() {
    let me = fakeProc(330, 1, "helper", cwd: proj)
    let job = fakeProc(331, 1, "python3", args: ["python3", "x.py"], cwd: proj)
    let rates: [pid_t: Rate] = [330: Rate(cpu: 90, pcore: 50, watts: 1), 331: Rate(cpu: 90, pcore: 50, watts: 1)]
    let c = Classifier(cfg: testConfig(), procs: table([me, job]), rates: rates, held: [], jobPids: [], exempt: [], selfPids: [330])
    let d = c.with(held: [HeldInfo(pid: 331, start: job.start, frozen: true, eased: true, manual: false)], exempt: [])
    let e = d.with(held: [], exempt: [HeldInfo.key(331, job.start)])
    check(c.verdict(331).status == .watched && d.verdict(331).status == .paused && d.protection(330) != nil
          && d.verdict(330).status == .protected && e.verdict(331).why.contains("you resumed it") && e.isProject(331) == nil,
          "classifierWithHeldReusesProtection")
}

/// protectPaths match whatever the case, in the executable path or the first argument, and say which entry.
func protectedPathIgnoresCase() {
    var cfg = Config()
    cfg.protectPaths = ["/Opt/Agent-CLI/", "", "~/.Local/Share/Tool/"]
    let home = Paths.home.lowercased()
    check(cfg.protectedPath(exe: "/opt/agent-cli/bin/run", argv0: nil) == "/Opt/Agent-CLI/"
          && cfg.protectedPath(exe: "/usr/bin/node", argv0: "/OPT/AGENT-CLI/cli.js") == "/Opt/Agent-CLI/"
          && cfg.protectedPath(exe: Paths.home + "/.local/share/tool/v1/x", argv0: "x") == "~/.Local/Share/Tool/"
          && cfg.protectedPath(exe: home + "/.local/other/x", argv0: "x") == nil
          && cfg.protectedPath(exe: "/usr/bin/python3", argv0: "python3") == nil
          && cfg.protectedPath(exe: nil, argv0: nil) == nil && Config().protectedPath(exe: "/opt/agent-cli/x", argv0: nil) == nil,
          "protectedPathIgnoresCase")
}

func guardFixTests() {
    smcParamIs80Bytes()
    smcFourCC()
    smcUnknownKeyIsNil()
    powerPrefersSMC()
    pressureNeedsHeat()
    pressurePauseHoldsWhileThrottled()
    configPressureChipMin()
    levelStepsDownSlowly()
    interactiveShellSkipsOptionValues()
    typedIntoInitFileTerminalCantPause()
    shellReadingAPipeIsNotInteractive()
    procsStdinIsTerminal()
    childWaitReportsTheSignal()
    supervisorRaisesOnlyNonCoreSignals()
    earlySignalsPassedOnOnce()
    jobSignalledIsReadAfresh()
    setAsideNeverOverwrites()
    classifierWithHeldReusesProtection()
    protectedPathIgnoresCase()
}
