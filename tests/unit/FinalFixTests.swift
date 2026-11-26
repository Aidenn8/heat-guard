import Foundation

// MARK: the release pass (`heat uninstall`, and every guard as it starts)

/// The scheduling priority `ps` shows for a process ("4" at background priority, on the efficiency cores).
func schedPriority(_ pid: pid_t) -> String {
    let p = Process()
    let out = Pipe()
    p.executableURL = URL(fileURLWithPath: "/bin/ps")
    p.arguments = ["-o", "pri=", "-p", String(pid)]
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return "" }
    p.waitUntilExit()
    return String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// held.json left by a guard that never released (killed): the pass thaws and restores what it can, keeps
/// what it can't (here, an entry for this very process, which is never signalled) and says so, drops
/// entries for processes that have exited, and prunes exempt.json the same way.
func releasePassFreesWhatAGuardLeft() {
    func spawnSleep() -> pid_t? {
        var pid: pid_t = 0
        let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
        return posix_spawn(&pid, "/bin/sleep", nil, nil, argv, environ) == 0 ? pid : nil
    }
    guard let a = spawnSleep(), let gone = spawnSleep(), let pa = Procs.get(a), let pg = Procs.get(gone),
          let me = Procs.get(getpid()) else {
        check(false, "releasePassFreesWhatAGuardLeft (spawn)"); return
    }
    defer { kill(a, SIGCONT); kill(a, SIGKILL); var st: Int32 = 0; waitpid(a, &st, 0) }
    kill(gone, SIGKILL)
    var st: Int32 = 0
    waitpid(gone, &st, 0)
    // As the guard leaves them: intent written, then the signals sent.
    kill(a, SIGSTOP)
    _ = Procs.ease(a, start: pa.start)
    usleep(50_000)
    let frozenBefore = Procs.get(a)?.stopped == true && schedPriority(a) == "4"
    let held = [
        Held(pid: a, start: pa.start, name: "sleep", folder: "/p", eased: true, frozen: true, canFreeze: true,
             manual: true, wasBackground: false),
        Held(pid: gone, start: pg.start, name: "sleep", folder: "/p", eased: false, frozen: true, canFreeze: true,
             manual: false, wasBackground: false),
        Held(pid: getpid(), start: me.start, name: "unit", folder: "/p", eased: false, frozen: true, canFreeze: true,
             manual: false, wasBackground: false),
    ]
    Release.save(held)
    ExemptList.save([HeldInfo.key(a, pa.start), HeldInfo.key(gone, pg.start)])
    let r = Release.leftovers()
    usleep(50_000)
    let after = Procs.get(a)
    let left = ((readJSON(Paths.held) as? [[String: Any]]) ?? []).compactMap(Held.init)
    let lines = Release.summary(r).joined(separator: "\n")
    check(frozenBefore && after?.stopped == false && schedPriority(a) != "4" && r.released == 1
          && r.kept.map(\.pid) == [getpid()] && left.map(\.pid) == [getpid()] && r.unreadable == nil
          && r.exempt == [HeldInfo.key(a, pa.start)] && ExemptList.load() == [HeldInfo.key(a, pa.start)]
          && lines.contains("Couldn't release 1 process(es) yet") && lines.contains("unit (pid \(getpid())), paused")
          && !lines.contains("Released everything"), "releasePassFreesWhatAGuardLeft")
    // Once nothing is left, it says so; and an empty held.json gives the same.
    Release.save([])
    let clean = Release.leftovers()
    check(clean.released == 0 && clean.kept.isEmpty && Release.summary(clean) == ["Released everything it had slowed or paused."]
          && ((readJSON(Paths.held) as? [Any]) ?? [1]).isEmpty, "releasePassSaysReleasedEverythingOnlyWhenEmpty")
    unlink(Paths.held)
    unlink(Paths.exempt)
}

/// A held.json that can't be read in full is set aside (never overwritten) and the readable entries are
/// still released; the summary carries the warning.
func releasePassKeepsAnUnreadableFile() {
    try? #"[{"pid":999999,"start":1},{"pid":"x"}]"#.write(toFile: Paths.held, atomically: true, encoding: .utf8)
    let r = Release.leftovers()
    let aside = ((try? FileManager.default.contentsOfDirectory(atPath: Paths.root)) ?? []).filter { $0.hasPrefix("held.json.unreadable-") }
    check(r.unreadable?.contains("could not be read in full") == true && aside.count == 1 && r.kept.isEmpty
          && Release.summary(r).first?.hasPrefix("Warning: held.json") == true, "releasePassKeepsAnUnreadableFile")
    for f in aside { unlink(Paths.root + "/" + f) }
    unlink(Paths.held)
}

/// daemon.lock: a second taker waits, then gives up while the first still holds it, and gets it once let go.
func guardLockWaitsThenGivesUp() {
    guard case .taken(let fd) = GuardLock.take(wait: 0) else { check(false, "guardLockWaitsThenGivesUp (first)"); return }
    // flock locks belong to the open file, so a second open in this process conflicts like another process would.
    let t0 = Date()
    let second = GuardLock.take(wait: 0.5)
    let waited = Date().timeIntervalSince(t0)
    var busy = false
    if case .busy = second { busy = true }
    close(fd)
    var third = false
    if case .taken(let fd3) = GuardLock.take(wait: 0) { third = true; close(fd3) }
    check(busy && waited >= 0.4 && third, "guardLockWaitsThenGivesUp")
}

// MARK: events.log rotation

/// events.log is moved to events.1.log once it passes the limit (replacing the one before); the last
/// events and the history read across both files.
func eventLogRotates() {
    unlink(Paths.events)
    unlink(Paths.oldEvents)
    let base = Date(timeIntervalSince1970: 1_795_600_000)
    for i in 0..<30 { EventLog.append("event \(i) " + String(repeating: "x", count: 40), now: base.addingTimeInterval(Double(i) * 60), rotateAt: 600) }
    let current = (try? String(contentsOfFile: Paths.events, encoding: .utf8)) ?? ""
    let old = (try? String(contentsOfFile: Paths.oldEvents, encoding: .utf8)) ?? ""
    let size = { (p: String) -> Int in ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? Int) ?? -1 }
    let tail = Events.tail(12)
    let texts = tail.compactMap { ($0["text"] as? String)?.split(separator: " ").prefix(2).joined(separator: " ") }
    let hist = History.events(since: base.timeIntervalSince1970 + 20 * 60)
    let oldFirst = old.split(separator: "\n").first.map(String.init) ?? ""
    check(!old.isEmpty && size(Paths.oldEvents) <= 600 + 80 && size(Paths.events) <= 600 + 80
          && current.hasSuffix("event 29 " + String(repeating: "x", count: 40) + "\n")
          && !oldFirst.contains("event 0 ")   // the first rotation's file was replaced by later ones
          && texts == (18..<30).map { "event \($0)" }
          && hist.count == 10 && (hist.first?["text"] as? String)?.hasPrefix("event 20 ") == true
          && (hist.last?["text"] as? String)?.hasPrefix("event 29 ") == true, "eventLogRotates")
    // Right after a rotation events.log holds one line: the rest of the tail comes from events.1.log.
    unlink(Paths.events)
    unlink(Paths.oldEvents)
    try? "2026-11-26 01:00:00 older a\n2026-11-26 01:00:01 older b\n".write(toFile: Paths.oldEvents, atomically: true, encoding: .utf8)
    try? "2026-11-26 01:00:02 newest\n".write(toFile: Paths.events, atomically: true, encoding: .utf8)
    let across = Events.tail(5).compactMap { $0["text"] as? String }
    unlink(Paths.events)
    let onlyOld = Events.tail(5).compactMap { $0["text"] as? String }
    check(across == ["older a", "older b", "newest"] && onlyOld == ["older a", "older b"], "eventsTailReadsAcrossRotation")
    unlink(Paths.oldEvents)
}

// MARK: settings and names

/// Paths in the launchd plist are XML-escaped, so a folder named with & or < still gives a valid plist
/// that says exactly that path.
func plistEscapesPaths() {
    let root = "/x/R&D <tests>/\"q\"/it's"
    let bin = root + "/bin/heat"
    let text = LaunchAgent.plist(bin: bin, root: root)
    let plist = (try? PropertyListSerialization.propertyList(from: Data(text.utf8), format: nil)) as? [String: Any]
    let args = plist?["ProgramArguments"] as? [String]
    let env = plist?["EnvironmentVariables"] as? [String: String]
    check(text.contains("R&amp;D &lt;tests&gt;") && !text.contains("R&D") && args == [bin, "daemon"]
          && env?["HEAT_HOME"] == root && plist?["StandardErrorPath"] as? String == root + "/daemon.err"
          && plist?["Label"] as? String == Paths.agentLabel, "plistEscapesPaths")
}

/// Common terminals and shells are never touched, by the name their process has (any case), and a job
/// typed into one of the added shells in a terminal is only ever slowed.
func builtinTerminalsAndShells() {
    let c = Config()
    let names = ["ghostty", "Ghostty", "kitty", "wezterm", "wezterm-gui", "WezTerm-GUI", "alacritty", "Alacritty",
                 "stable", "Hyper", "Tabby", "nu", "xonsh", "pwsh", "elvish", "zsh", "Terminal", "iTerm2"]
    let nu = fakeProc(330, 1, "nu", exe: "/opt/homebrew/bin/nu", args: ["nu"], tty: true)
    let typed = fakeProc(331, 330, "python3", args: ["python3", "train.py"], cwd: proj, tty: true)
    let cl = classifier([nu, typed], [331: 90])
    check(names.allSatisfy { c.isIgnoredName($0) } && !c.isIgnoredName("python3") && cl.protection(330) != nil
          && cl.isProject(331) == proj && cl.pauseBlocker(331) != nil, "builtinTerminalsAndShells")
}

func finalFixTests() {
    releasePassFreesWhatAGuardLeft()
    releasePassKeepsAnUnreadableFile()
    guardLockWaitsThenGivesUp()
    eventLogRotates()
    plistEscapesPaths()
    builtinTerminalsAndShells()
}
