import Foundation

/// The background loop. Levels:
///   0 OK     nothing touched (except what you paused or slowed by hand)
///   1 EASE   busy project processes moved to the efficiency cores
///   2 PAUSE  busy project processes frozen (SIGSTOP) until the Mac cools; resumed with SIGCONT
/// Nothing is ever killed.
final class Daemon {
    /// Working-folder lookups per check, for the busiest processes (plus the held ones).
    static let cwdBudget = 40
    /// Battery readings kept for the trend, in seconds.
    static let trendWindow = 600.0

    private var cfg = Config()
    private var cfgStamp: String?
    private var cfgWarning: String?
    private var level = 0
    private var levelSince: UInt64 = 0                       // monotonic, for "not sooner than 3 checks"
    private var levelSinceWall = Date().timeIntervalSince1970
    private var reason = "all clear"
    private var pressureStreak = 0
    private var chipStreak = 0
    /// Checks in a row without a reading, per sensor; and the sensors that have answered at least once.
    private var missing: [String: Int] = [:]
    private var seen: Set<String> = []
    private let sampler = Sampler()
    private var held: [pid_t: Held] = [:]
    /// `HeldInfo.key` of processes you resumed while the guard held them: left alone until they exit.
    /// Kept in exempt.json (see `ExemptList`), so a restart of the guard doesn't hold them again.
    private var exempt: Set<String> = []
    private var batteryPoints: [(t: Double, c: Double)] = []
    private var trend: Double?
    private var eta: Double?
    private var warming: String?
    private var lastWarming = -Double.infinity
    /// When "macOS reports heavy throttling, but nothing here is hot" was last logged (monotonic seconds).
    private var lastUnconfirmedNote = -Double.infinity
    /// In a pause that backed-up pressure started: it holds while macOS keeps reporting the pressure.
    private var heldOnPressure = false
    private var snoozedBefore = false
    private var lastNote: [String: Date] = [:]
    private let me = getpid()
    private var daemonStart: UInt64 = 0
    private var lockFD: Int32 = -1
    private var timer: DispatchSourceTimer?
    private var sources: [DispatchSourceProtocol] = []
    private var configWatch: DispatchSourceFileSystemObject?
    private var configWatchStamp: String?
    private var configCheckQueued = false
    private var lastTick: UInt64 = 0
    private var pokeQueued = false
    private var holdFailureNoted = false

    func run() -> Never {
        Paths.ensure()
        takeLock()
        releaseLeftovers()   // first, before anything that could fail, reading the config included
        let (c, warning) = Config.loadChecked()
        cfg = c
        cfgStamp = Config.stamp()
        cfgWarning = warning
        daemonStart = Procs.get(me)?.start ?? 0
        for sig in [SIGTERM, SIGINT, SIGHUP] { onSignal(sig) { [unowned self] in self.shutdown() } }
        onSignal(SIGUSR1) { [unowned self] in self.poke() }   // installed before state.json says we take requests
        watchConfig()
        LogFile.prepare()
        sampler.cwdLimit = Daemon.cwdBudget
        _ = sampler.sample()   // baseline for the first rates
        levelSince = Procs.monotonicNs()
        event("guard started, checking every \(seconds(cfg.intervalSeconds)) s")
        if let warning { event("warning: \(warning)") }
        schedule()
        dispatchMain()
    }

    /// One guard per HEAT_HOME. If another holds the lock (say, the previous one is still releasing
    /// what it held), wait up to 10 s; then give up with a non-zero exit so launchd tries again later.
    private func takeLock() {
        switch GuardLock.take(wait: 10) {
        case .taken(let fd): lockFD = fd
        case .cantOpen: eprint("heat: can't open \(Paths.lock)"); exit(75)
        case .busy:
            eprint("heat: another guard is already running for \(Paths.root); exiting")
            exit(75)   // EX_TEMPFAIL
        }
    }

    private func onSignal(_ sig: Int32, _ action: @escaping () -> Void) {
        signal(sig, SIG_IGN)
        let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        s.setEventHandler(handler: action)
        s.resume()
        sources.append(s)
    }

    private func schedule() {
        timer?.cancel()
        let iv = cfg.intervalSeconds
        let t = DispatchSource.makeTimerSource(queue: .main)
        // 10% leeway lets macOS batch this wakeup with others, which saves power.
        t.schedule(deadline: .now() + min(2, iv), repeating: iv, leeway: .milliseconds(Int(iv * 100)))
        t.setEventHandler { [unowned self] in self.tick(counted: true) }
        t.resume()
        timer = t
    }

    /// A request arrived (SIGUSR1) or the config changed: check now, but at most once a second.
    private func poke() {
        guard !pokeQueued else { return }
        let since = Double(Procs.monotonicNs() &- lastTick) / 1e9
        if lastTick == 0 || since >= 1 { tick(counted: false); return }
        pokeQueued = true
        DispatchQueue.main.asyncAfter(deadline: .now() + (1 - since)) { [unowned self] in
            self.pokeQueued = false
            self.tick(counted: false)
        }
    }

    // MARK: config

    /// Reread config.json as soon as it changes (written in place or replaced), not only at the next
    /// check, so fixing a too-long interval takes effect at once.
    private func watchConfig() {
        let dir = open(Paths.root, O_EVTONLY)
        if dir >= 0 {
            let s = DispatchSource.makeFileSystemObjectSource(fileDescriptor: dir, eventMask: [.write], queue: .main)
            s.setEventHandler { [unowned self] in self.configMayHaveChanged() }
            s.setCancelHandler { close(dir) }
            s.resume()
            sources.append(s)
        }
        watchConfigFile()
    }

    private func watchConfigFile() {
        configWatch?.cancel()
        configWatch = nil
        configWatchStamp = Config.stamp()
        let fd = open(Paths.config, O_EVTONLY)
        guard fd >= 0 else { return }
        let s = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .extend, .delete, .rename, .attrib],
                                                          queue: .main)
        s.setEventHandler { [unowned self] in self.configMayHaveChanged() }
        s.setCancelHandler { close(fd) }
        s.resume()
        configWatch = s
    }

    /// The folder also changes with every state.json and held.json write: only a changed, replaced, new or
    /// removed config.json leads anywhere (one stat to tell).
    private func configMayHaveChanged() {
        guard configAction().check, !configCheckQueued else { return }
        configCheckQueued = true
        // Give a write in progress a moment to finish.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [unowned self] in
            self.configCheckQueued = false
            let stamp = Config.stamp()
            if self.configAction(stamp).rewatch { self.watchConfigFile() }   // replaced, created or removed
            if stamp != self.cfgStamp { self.poke() }
        }
    }

    private func configAction(_ stamp: String? = Config.stamp()) -> (check: Bool, rewatch: Bool) {
        Config.watchAction(current: stamp, loaded: cfgStamp, watched: configWatchStamp, watching: configWatch != nil)
    }

    @discardableResult
    private func reloadConfig() -> Bool {
        let stamp = Config.stamp()
        guard stamp != cfgStamp else { return false }
        let oldInterval = cfg.intervalSeconds
        let (c, warning) = Config.loadChecked()
        cfg = c
        cfgStamp = stamp
        cfgWarning = warning
        event(warning.map { "warning: \($0)" } ?? "config reloaded")
        if cfg.intervalSeconds != oldInterval { schedule() }
        return true
    }

    // MARK: the check

    /// One check. `counted` is false for an extra check run because of a request or a config change:
    /// it acts on the latest readings but doesn't advance the "N checks in a row" counters, the trend or the log.
    private func tick(counted: Bool) {
        lastTick = Procs.monotonicNs()
        reloadConfig()
        let requests = Requests.drain()

        sampler.cwdMinCPU = min(cfg.minCPUPercent, Classifier.busyCPU)
        sampler.cwdAlways = Set(held.keys)
        let s = sampler.sample()
        var procs = s.procs
        for (pid, h) in held where !h.folder.isEmpty && procs[pid]?.start == h.start && procs[pid]?.cwd == nil {
            procs[pid]?.cwd = h.folder   // lookup skipped or failed: keep the folder it was held in
        }
        let jobs = Jobs.list()
        for j in jobs where procs[j.pid]?.start != j.start && Procs.isGone(j.pid, start: j.start) { Jobs.removeIfStale(j) }
        let jobPids = Jobs.descendants(procs, jobs)
        // Jobs whose `heat run` supervisor just passed a signal on (Ctrl-C, say) and woke them to act on it.
        let wall = Date().timeIntervalSince1970
        let justSignalled = Jobs.descendants(procs, jobs.filter { $0.signalledRecently(now: wall) })
        forgetGone(procs)

        // The one full classification of this check; after requests and actions only the holds change.
        var c = Classifier(cfg: cfg, procs: procs, rates: s.rates, held: heldInfo, jobPids: jobPids, exempt: exempt,
                           selfPids: [me])
        if !requests.isEmpty {
            for r in requests { handle(r, c, procs) }
            c = c.with(held: heldInfo, exempt: exempt)
        }

        let until = Snooze.until()
        let snoozed = until > Date()
        let from = level
        let hadFrozen = held.values.contains { $0.frozen && !$0.manual }
        decide(s.reading, counted: counted, snoozed: snoozed)
        noteSnooze(snoozed, until: until)
        if counted { updateTrend(s, snoozed: snoozed) }
        warnings = currentWarnings()
        apply(c, procs, s.rates, justSignalled: justSignalled, jobs: jobs, jobPids: jobPids)
        if from != level { announce(from: from, hadFrozen: hadFrozen, s: s, snoozed: snoozed) }
        writeState(s, c.with(held: heldInfo, exempt: exempt), procs)   // statuses as they are after this check's actions
        if counted { appendLog(s) }
    }

    private var warnings: [String] = []

    private var heldInfo: [HeldInfo] { held.values.map(\.info) }

    /// Forget holds (and exemptions) only for processes confirmed gone: a pid missing from one scan may
    /// be a failed read, and forgetting a paused process that is still there would leave it frozen.
    private func forgetGone(_ procs: [pid_t: Proc]) {
        var changed = false
        for (pid, h) in held where procs[pid]?.start != h.start && Procs.isGone(pid, start: h.start) {
            held[pid] = nil
            changed = true
        }
        if changed { saveHeld() }
        let live = ExemptList.live(exempt, procs: procs)
        if live != exempt {
            exempt = live
            ExemptList.save(exempt)
        }
    }

    // MARK: levels

    private func decide(_ r: Reading, counted: Bool, snoozed: Bool) {
        let batt = r.battery, chip = r.chip
        if counted {
            pressureStreak = r.pressure >= cfg.pressurePause ? pressureStreak + 1 : 0
            if let chip { chipStreak = chip >= cfg.chipEase ? chipStreak + 1 : 0 }
            track("battery", batt, expected: BatteryPack.present)
            track("chip", chip, expected: false)
        }
        let call = LevelRule.call(battery: batt, chip: chip, pressure: r.pressure, pressureStreak: pressureStreak,
                                  chipStreak: chipStreak, heldOnPressure: heldOnPressure, cfg: cfg)
        let why = call.why
        let unknown = unreadable(batt, chip)
        let now = Procs.monotonicNs()
        let heldFor = Double(now &- levelSince) / 1e9
        let next = LevelRule.next(level: level, want: call.want, stay: call.stay, heldFor: heldFor,
                                  interval: cfg.intervalSeconds, unknown: !unknown.isEmpty, snoozed: snoozed)
        heldOnPressure = LevelRule.holdsOnPressure(next: next, call: call, before: heldOnPressure)
        // macOS alone said to pause (it has said "trapping" with the chip at 44 °C): say so, now and then.
        let nowSeconds = Double(now) / 1e9
        if LevelRule.notesUnconfirmed(call, next: next, snoozed: snoozed), nowSeconds - lastUnconfirmedNote >= 30 * 60 {
            lastUnconfirmedNote = nowSeconds
            event(LevelRule.unconfirmedNote(chip: chip, battery: batt))
        }

        if next != level {
            level = next
            levelSince = now
            levelSinceWall = Date().timeIntervalSince1970
        }
        if level > 0, !why.isEmpty {
            reason = why.joined(separator: ", ")
        } else if level > 0, !unknown.isEmpty {
            reason = "holding: \(unknown.joined(separator: " and ")) temperature unreadable"
        } else if level > 0 {
            if !reason.hasSuffix("(cooling)") { reason += " (cooling)" }
        } else {
            reason = snoozed ? "snoozed" : "all clear"
        }
    }

    /// Sensors expected to answer that didn't (a battery the Mac has, or a sensor that answered before).
    private func unreadable(_ batt: Double?, _ chip: Double?) -> [String] {
        var out: [String] = []
        if batt == nil && (BatteryPack.present || seen.contains("battery")) { out.append("battery") }
        if chip == nil && seen.contains("chip") { out.append("chip") }
        return out
    }

    private func track(_ name: String, _ value: Double?, expected: Bool) {
        if value != nil {
            if (missing[name] ?? 0) >= 3 { event("\(name) temperature readable again") }
            missing[name] = 0
            seen.insert(name)
        } else if expected || seen.contains(name) {
            missing[name, default: 0] += 1
            if missing[name] == 3 {
                event("warning: \(name) temperature unreadable for 3 checks; holding the current level until it reads again")
            }
        }
    }

    private func noteSnooze(_ snoozed: Bool, until: Date) {
        defer { snoozedBefore = snoozed }
        if snoozed && !snoozedBefore {
            event("snoozed until \(clockTime(until)); the guard takes no action until then")
        } else if !snoozed && snoozedBefore {
            event("snooze ended; the guard is acting again")
            // Ran out by itself (the file is still there): say so. Turned off by you: you know.
            if until > .distantPast { notify("Snooze over: the guard is watching again.", key: "snooze", minutes: 1) }
        }
    }

    private func updateTrend(_ s: Sample, snoozed: Bool) {
        let now = s.t
        if let b = s.reading.battery { batteryPoints.append((now, b)) }
        batteryPoints.removeAll { $0.t < now - Daemon.trendWindow || $0.t > now + 60 }   // also drops clock jumps
        trend = Trend.slope(batteryPoints)
        eta = nil
        warming = nil
        guard let b = s.reading.battery, let tr = trend else { return }
        eta = Trend.eta(current: b, slope: tr, limit: cfg.batteryEase)
        guard let e = eta, let text = Trend.warning(battery: b, slope: tr, calm: cfg.batteryCalm, ease: cfg.batteryEase) else { return }
        warming = text
        guard now - lastWarming >= 30 * 60 else { return }
        lastWarming = now
        event("warning: " + text)
        if !snoozed {
            notify(String(format: "Battery warming: %.1f °C and rising %.1f °C every 10 min. Project jobs slow down at %@ °C, in about %.0f min at this rate.",
                          b, tr, seconds(cfg.batteryEase), max(1, e)), key: "warming", minutes: 30)
        }
    }

    private func currentWarnings() -> [String] {
        var out: [String] = []
        for (name, n) in missing.sorted(by: { $0.key < $1.key }) where n >= 3 {
            out.append("\(name) temperature unreadable for \(n) checks; holding the current level")
        }
        if let warming { out.append(warming) }
        if let cfgWarning { out.append(cfgWarning) }
        return out
    }

    // MARK: acting

    /// `justSignalled`: processes whose `heat run` supervisor just passed a signal on and woke them; they
    /// are not paused again until `Job.holdOff` has passed, so they can act on it (stop, say).
    private func apply(_ c: Classifier, _ procs: [pid_t: Proc], _ rates: [pid_t: Rate], justSignalled: Set<pid_t>,
                       jobs: [Job], jobPids: Set<pid_t>) {
        // 1. Let go of what no longer qualifies: any hold on a process that is now protected (say, its name
        //    was excluded), and automatic holds at level 0 or whose process stopped being project work
        //    (config changed, resumed by you). Processes missing from this scan are left as they are.
        var changed = false
        for (pid, h) in held {
            guard let p = procs[pid], p.start == h.start else { continue }
            if c.protection(pid) != nil || (!h.manual && (level == 0 || c.isProject(pid) == nil)), release(h) {
                held[pid] = nil   // kept (and tried again next check) if it couldn't be undone
                changed = true
            }
        }
        // A manual pause that something else resumed (fg, kill -CONT) is over. Asked of the process now, not
        // of the sample: a pause requested in this very check came after the sample was taken.
        for (pid, h) in held where h.manual && h.frozen {
            guard let now = Procs.get(pid), now.start == h.start, !now.stopped else { continue }
            held[pid]?.frozen = false
            if !h.eased { held[pid] = nil }
            changed = true
        }
        if changed { saveHeld() }

        // 2. Decide, recording the intent before any signal is sent.
        var easeNow: [pid_t] = [], freezeNow: [pid_t] = [], thawNow: [pid_t] = []
        var woke = false
        if level >= 1 {
            var targets: [(pid: pid_t, folder: String)] = []
            for pid in procs.keys where held[pid] == nil {
                if let folder = c.isProject(pid) { targets.append((pid, folder)) }
            }
            targets.sort { rank(rates[$0.pid]) > rank(rates[$1.pid]) }   // most watts first
            for (pid, folder) in targets {
                guard let p = procs[pid] else { continue }
                held[pid] = Held(pid: pid, start: p.start, name: p.name, folder: folder, eased: true, frozen: false,
                                 canFreeze: c.pauseBlocker(pid) == nil, manual: false, wasBackground: Procs.isEased(pid))
                easeNow.append(pid)
            }
        }
        for (pid, h) in held where !h.manual {
            guard let p = procs[pid], p.start == h.start else { continue }
            let canFreeze = c.pauseBlocker(pid) == nil
            held[pid]?.canFreeze = canFreeze
            if level >= 2, canFreeze, justSignalled.contains(pid) {
                // Its supervisor passed a signal on in the last 3 s and woke it: leave it running so it can act
                // on it. If it is still stopped (a pause crossed the wake), wake it too, and record "running"
                // only once it is. (Recording "running" for a stopped process would leave it stopped for good.)
                if h.frozen {
                    guard let now = Procs.get(pid), now.start == h.start else { continue }   // can't tell: keep the record
                    if now.stopped && !Procs.thaw(pid, start: h.start) { continue }
                    held[pid]?.frozen = false
                    woke = true
                }
            } else if level >= 2, canFreeze, !h.frozen || !p.stopped {
                held[pid]?.frozen = true   // also re-freezes if something resumed it
                freezeNow.append(pid)
            } else if h.frozen, level < 2 || !canFreeze {
                thawNow.append(pid)
            }
        }
        guard !easeNow.isEmpty || !freezeNow.isEmpty || !thawNow.isEmpty else {
            if dropEmptyHolds() || woke { saveHeld() }
            return
        }
        if !easeNow.isEmpty || !freezeNow.isEmpty, !saveHeld() {
            // Without the record a crash could strand a frozen process: don't act this time.
            for pid in easeNow { held[pid] = nil }
            for pid in freezeNow { held[pid]?.frozen = false }
            easeNow = []
            freezeNow = []
            if !holdFailureNoted { event("warning: can't write \(Paths.held), so nothing new is slowed or paused") }
            holdFailureNoted = true
        } else {
            holdFailureNoted = false
        }

        // 3. Act, then record what actually happened.
        for pid in easeNow {
            guard let h = held[pid] else { continue }
            if !Procs.ease(pid, start: h.start) { held[pid]?.eased = false }
        }
        for pid in freezeNow {
            guard let h = held[pid] else { continue }
            // Its `heat run` supervisor may have passed a signal on since this check began (Ctrl-C, say): read
            // its file again right before pausing, so the job isn't frozen with the signal still pending.
            if jobPids.contains(pid), Jobs.signalledJustNow(pid, procs: procs, jobs: jobs, now: Date().timeIntervalSince1970) {
                held[pid]?.frozen = false
                continue
            }
            if !Procs.freeze(pid, start: h.start) { held[pid]?.frozen = false }
        }
        for pid in thawNow {
            guard let h = held[pid] else { continue }
            if Procs.thaw(pid, start: h.start) || Procs.isGone(pid, start: h.start) { held[pid]?.frozen = false }
        }
        dropEmptyHolds()
        saveHeld()
    }

    /// An automatic hold that ended up neither slowed nor paused (the change didn't take) holds nothing:
    /// drop it, so the process is a target again at the next check rather than skipped for the whole spell.
    @discardableResult
    private func dropEmptyHolds() -> Bool {
        let empty = held.filter { !$0.value.manual && !$0.value.eased && !$0.value.frozen }.keys
        for pid in empty { held[pid] = nil }
        return !empty.isEmpty
    }

    // MARK: requests

    private func handle(_ r: Request, _ c: Classifier, _ procs: [pid_t: Proc]) {
        func answer(_ ok: Bool, _ text: String, log: String? = nil) {
            if let log { event(ok ? log : "warning: " + log) }
            Requests.reply(r.id, ok: ok, text: text)
        }
        switch r.action {
        case "snooze":
            let m = min(Snooze.maxMinutes, r.minutes ?? 30)
            guard m.isFinite, m > 0 else { Snooze.set(minutes: 0); answer(true, "Snooze off: the guard is acting again."); return }
            Snooze.set(minutes: m)
            answer(true, "Snoozed for \(Int(m.rounded())) min: anything slowed or paused for heat is released now.")
        case "unsnooze":
            Snooze.set(minutes: 0)
            answer(true, "Snooze off: the guard is acting again.")
        case "pause", "slow", "resume":
            guard let pid = r.pid, let start = r.start, let p = procs[pid], p.start == start else {
                let what = r.pid.map { "process \($0)" } ?? "that process"
                answer(false, "Can't \(r.action) \(what): it is no longer running.")
                return
            }
            let who = "\(p.name) (pid \(pid))"
            switch r.action {
            case "pause": pauseByHand(p, who, c, answer)
            case "slow": slowByHand(p, who, c, answer)
            default: resumeByHand(p, who, answer)
            }
        default:
            answer(false, "The guard doesn't know the request \"\(r.action)\".")
        }
    }

    private func newHold(_ p: Proc, _ c: Classifier) -> Held {
        Held(pid: p.pid, start: p.start, name: p.name, folder: c.verdict(p.pid).folder ?? p.cwd ?? "", eased: false,
             frozen: false, canFreeze: c.pauseBlocker(p.pid) == nil, manual: true, wasBackground: false)
    }

    private func pauseByHand(_ p: Proc, _ who: String, _ c: Classifier, _ answer: (Bool, String, String?) -> Void) {
        if let blocker = c.pauseBlocker(p.pid) {
            answer(false, "Can't pause \(who): \(blocker).", "can't pause \(who): \(blocker)")
            return
        }
        // On failure the record goes back to what it was: an automatic hold stays automatic, so it is
        // still released when the Mac cools.
        let previous = held[p.pid]
        var h = previous ?? newHold(p, c)
        h.manual = true
        if h.frozen && p.stopped {
            held[p.pid] = h
            saveHeld()
            answer(true, "\(who) is paused; it now stays paused until you run `heat resume \(p.pid)`.", "\(who) now paused by you")
            return
        }
        h.frozen = true
        held[p.pid] = h
        guard saveHeld() else {
            held[p.pid] = previous
            answer(false, "Can't pause \(who): couldn't write \(Paths.held).", "can't pause \(who): couldn't write held.json")
            return
        }
        guard Procs.freeze(p.pid, start: p.start) else {
            held[p.pid] = previous
            saveHeld()
            answer(false, "Can't pause \(who): it didn't accept the signal.", "can't pause \(who)")
            return
        }
        saveHeld()
        answer(true, "Paused \(who). It stays paused until you run `heat resume \(p.pid)`.", "paused \(who) at your request")
    }

    private func slowByHand(_ p: Proc, _ who: String, _ c: Classifier, _ answer: (Bool, String, String?) -> Void) {
        if let prot = c.protection(p.pid) {
            answer(false, "Can't slow \(who): \(prot).", "can't slow \(who): \(prot)")
            return
        }
        if Classifier.isSystem(p) {
            answer(false, "Can't slow \(who): it is part of macOS.", "can't slow \(who): it is part of macOS")
            return
        }
        // Marked as yours only once it has worked; on failure the record keeps what really happened (a
        // pause already undone) with its old owner, or goes if it then holds nothing.
        let previous = held[p.pid]
        var h = previous ?? newHold(p, c)
        func keepAsWas() { held[p.pid] = previous == nil || (!h.eased && !h.frozen) ? nil : h }
        if h.frozen {
            guard Procs.thaw(p.pid, start: p.start) else {
                answer(false, "Can't slow \(who): it didn't accept the signal to resume.", "can't slow \(who)")
                return
            }
            h.frozen = false
            if previous != nil {
                keepAsWas()
                saveHeld()
            }
        }
        if !h.eased {
            var intent = h
            intent.wasBackground = Procs.isEased(p.pid)
            intent.eased = true
            held[p.pid] = intent
            guard saveHeld() else {
                keepAsWas()
                answer(false, "Can't slow \(who): couldn't write \(Paths.held).", "can't slow \(who): couldn't write held.json")
                return
            }
            guard Procs.ease(p.pid, start: p.start) else {
                keepAsWas()
                saveHeld()
                answer(false, "Can't slow \(who): it didn't accept the change.", "can't slow \(who)")
                return
            }
            h = intent
        }
        h.manual = true
        held[p.pid] = h
        saveHeld()
        answer(true, "Slowed \(who) to the efficiency cores. Undo with `heat resume \(p.pid)`.",
               "slowed \(who) to the efficiency cores at your request")
    }

    private func resumeByHand(_ p: Proc, _ who: String, _ answer: (Bool, String, String?) -> Void) {
        guard let h = held[p.pid], h.start == p.start else {
            answer(true, "\(who) isn't slowed or paused by the guard, so there is nothing to resume.", nil)
            return
        }
        guard release(h) else {
            answer(false, "Couldn't resume \(who) just now; the guard will try again at its next check.",
                   "couldn't resume \(who); trying again at the next check")
            return
        }
        held[p.pid] = nil
        saveHeld()
        if h.manual {
            answer(true, "Resumed \(who).", "resumed \(who) at your request")
        } else {
            exempt.insert(HeldInfo.key(p.pid, p.start))
            ExemptList.save(exempt)
            answer(true, "Resumed \(who). The guard leaves it alone until it exits.",
                   "resumed \(who) at your request; the guard leaves it alone until it exits")
        }
    }

    // MARK: release

    private func release(_ h: Held) -> Bool { Release.undo(h) }

    /// Release every hold; the ones that couldn't be undone stay in held.json for the next start.
    /// Returns how many running processes were released.
    private func releaseAll(_ hs: [Held]) -> Int {
        let r = Release.all(hs)
        held = Dictionary(r.kept.map { ($0.pid, $0) }, uniquingKeysWith: { _, last in last })
        saveHeld()
        return r.released
    }

    /// Everything held.json lists from an earlier run (one that crashed or was killed) is released, and the
    /// processes you resumed before it stopped are remembered, less those that have exited since: the same
    /// pass `heat uninstall` makes (see `Release.leftovers`).
    private func releaseLeftovers() {
        let r = Release.leftovers()
        held = Dictionary(r.kept.map { ($0.pid, $0) }, uniquingKeysWith: { _, last in last })
        for pid in held.keys { held[pid]?.manual = false }   // retried like any automatic hold: released at level 0
        exempt = r.exempt
        if let w = r.unreadable { event("warning: " + w) }
        if r.released > 0 { event("released \(r.released) process(es) left from a previous run") }
        if !held.isEmpty { event("warning: couldn't release \(held.count) process(es) left from a previous run yet; trying again") }
    }

    private func shutdown() {
        let n = releaseAll(Array(held.values))
        unlink(Paths.state)
        event("guard stopped" + (n > 0 ? "; released \(n) process(es)" : "")
              + (held.isEmpty ? "" : "; \(held.count) left in held.json for the next start"))
        exit(0)
    }

    @discardableResult
    private func saveHeld() -> Bool { Release.save(Array(held.values)) }

    // MARK: reporting

    private func names(_ hs: [Held]) -> String {
        var seen: [String] = []
        for h in hs {
            let label = h.folder.isEmpty ? h.name : "\(h.name) (\(projectLabel(h.folder)))"
            if !seen.contains(label) { seen.append(label) }
        }
        return seen.count > 3 ? seen.prefix(3).joined(separator: ", ") + " and \(seen.count - 3) more"
                              : seen.joined(separator: ", ")
    }

    private func announce(from: Int, hadFrozen: Bool, s: Sample, snoozed: Bool) {
        let auto = held.values.filter { !$0.manual }
        let frozen = auto.filter { $0.frozen }
        let eased = auto.filter { $0.eased && !$0.frozen }
        event("\(levelName(from)) → \(levelName(level)): \(reason); slowed \(eased.count), paused \(frozen.count)")
        if snoozed { return }
        if level == 2 {
            var parts = ["Too hot: \(reason)."]
            if !frozen.isEmpty { parts.append("Paused \(names(frozen)) until it cools.") }
            if !eased.isEmpty { parts.append("Slowed \(names(eased)) (terminal job: start it with `heat run` so it can be paused).") }
            if frozen.isEmpty && eased.isEmpty {
                parts.append("No project jobs to pause.")
                if let top = s.rates.max(by: { rank($0.value) < rank($1.value) }),
                   let p = s.procs[top.key], top.value.cpu >= 20 {
                    parts.append(String(format: "Busiest: %@ (%.1f W, %.0f%% CPU).", p.name, top.value.watts, top.value.cpu))
                }
            }
            notify(parts.joined(separator: " "), key: "pause", minutes: 10)
        } else if from == 2 && hadFrozen {
            notify("Cooler now. Paused jobs are running again.", key: "resume", minutes: 10)
        } else if level == 1 && from == 0 && !eased.isEmpty {
            notify("Getting warm (\(reason)). Moved \(names(eased)) to the low-power cores.", key: "ease", minutes: 30)
        }
    }

    private func notify(_ text: String, key: String, minutes: Double) {
        guard cfg.notify else { return }
        if let last = lastNote[key], Date().timeIntervalSince(last) < minutes * 60 { return }
        lastNote[key] = Date()
        let esc = text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", "display notification \"\(esc)\" with title \"Heat guard\""]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
    }

    private func event(_ msg: String) { EventLog.append(msg) }

    /// state.json. `updated`, `interval`, `pid`, `level` and `reason` are what older `heat run` supervisors
    /// read to decide whether to wait, so they keep their names and meaning; everything else is added.
    private func writeState(_ s: Sample, _ c: Classifier, _ procs: [pid_t: Proc]) {
        var o = s.reading.dict
        o["updated"] = Date().timeIntervalSince1970
        o["lastCheck"] = s.t
        o["pid"] = me
        o["daemonStart"] = daemonStart
        o["interval"] = cfg.intervalSeconds
        o["level"] = level
        o["levelSince"] = levelSinceWall
        o["reason"] = reason
        o["snoozedUntil"] = Snooze.until().timeIntervalSince1970
        o["busy"] = c.busy()
        o["held"] = held.values.sorted { $0.pid < $1.pid }.map(\.dict)
        o["exempt"] = exempt.sorted()
        o["warnings"] = warnings
        o["trend"] = trend.map { ($0 * 100).rounded() / 100 } ?? NSNull()
        o["eta"] = eta.map { $0.rounded() } ?? NSNull()
        o["systemW"] = s.power.systemW.map(round1) ?? NSNull()
        writeJSON(o, Paths.state)
    }

    private func appendLog(_ s: Sample) {
        let top = s.rates.max { rank($0.value) < rank($1.value) }
        let r = s.reading
        var row = LogRow(t: s.t, level: level, pressure: r.pressure)
        (row.chip, row.ssd, row.battery, row.batteryVirtual) = (r.chip, r.ssd, r.battery, r.batteryVirtual)
        (row.onAC, row.charge) = (r.onAC, r.charge)
        row.eased = held.values.filter { $0.eased && !$0.frozen }.count
        row.paused = held.values.filter { $0.frozen }.count
        row.top = top.flatMap { s.procs[$0.key]?.name } ?? ""
        (row.topCPU, row.topW, row.topPcore) = (top?.value.cpu, top?.value.watts, top?.value.pcore)
        row.systemW = s.power.systemW
        row.trend = trend
        LogFile.append(row)
    }
}

/// Order for "busiest first": watts, then CPU.
private func rank(_ r: Rate?) -> (Double, Double) { (r?.watts ?? 0, r?.cpu ?? 0) }

/// Seconds or degrees without a pointless ".0" (2 → "2", 2.5 → "2.5").
private func seconds(_ x: Double) -> String { String(format: "%g", x) }
