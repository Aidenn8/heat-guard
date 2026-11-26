import Foundation

let usage = """
heat: keeps a fanless MacBook from running hot while your projects work

  heat                    same as heat status
  heat status             temperatures now, in plain words, and what the guard is doing
  heat run CMD...         run a command under the guard, so it can be paused cleanly when hot
  heat pause PID          pause one process now; it stays paused until you resume it
  heat slow PID           move one process to the efficiency cores until you resume it
  heat resume PID         undo pause or slow (a job the guard held is then left alone until it exits)
  heat exclude NAME       never touch processes with this name (adds it to ignoreNames)
  heat include NAME       undo exclude
  heat snooze [MIN|off]   hands off for MIN minutes (default 30, at most a day): what the heat paused or
                          slowed resumes at once; what you paused or slowed yourself stays that way
  heat report [HOURS]     what happened over the last HOURS (default 24)
  heat sensors            every raw temperature sensor
  heat snapshot [--json]  every process now: watts, CPU, and what the guard makes of it and why
  heat ui                 open Heat.app, the live window
  heat install            start the guard now and at every login (no admin password needed)
  heat uninstall          stop the guard, release anything it holds, and remove it from login
  heat help               this list

Settings: ~/.heat-guard/config.json   History: ~/.heat-guard/log.csv and events.log
"""

/// `heat snapshot`: two samples a second apart, then the same snapshot the app shows.
func snapshot(json: Bool) {
    let cfg = Config.load()
    let sampler = Sampler()
    _ = sampler.sample()
    usleep(1_000_000)
    let snap = Snapshot.make(sample: sampler.sample(), guardState: GuardState.load(), cfg: cfg,
                             events: Events.tail(Snapshot.maxEvents), selfUsage: nil, selfPids: [getpid()])
    if json {
        guard let text = Snapshot.json(snap, pretty: true) else { eprint("heat: couldn't encode the snapshot"); exit(1) }
        print(text)
        return
    }
    func d(_ o: [String: Any]?, _ k: String) -> Double? { (o?[k] as? NSNumber)?.doubleValue }
    let g = snap["guard"] as? [String: Any], sensors = snap["sensors"] as? [String: Any], power = snap["power"] as? [String: Any]
    var head = [g?["running"] as? Bool == true
                ? "guard on, \(g?["levelName"] as? String ?? "?") (\(g?["reason"] as? String ?? ""))"
                : "guard not running"]
    if let b = d(sensors, "battery") { head.append(String(format: "battery %.1f °C", b)) }
    if let c = d(sensors, "chip") { head.append(String(format: "chip %.1f °C", c)) }
    if let w = d(power, "system") { head.append(String(format: "Mac drawing %.1f W", w)) }
    if let w = d(power, "processes") { head.append(String(format: "your processes %.1f W", w)) }
    print(Style.bold("heat snapshot") + " · " + head.joined(separator: " · ") + "\n")
    let procs = snap["processes"] as? [[String: Any]] ?? []
    print("  " + Style.dim(pad("WATTS", 8) + pad("CPU", 7) + pad("P-CORE", 8) + pad("STATUS", 11) + pad("NAME", 22) + "WHY"))
    for p in procs.prefix(12) {
        let status = p["status"] as? String ?? ""
        let tone = status == "paused" ? 2 : status == "slowed" || status == "watched" ? 1 : 0
        print("  " + pad(String(format: "%.2f", d(p, "watts") ?? 0), 8) + pad(String(format: "%.0f%%", d(p, "cpu") ?? 0), 7)
              + pad(String(format: "%.0f%%", d(p, "pcore") ?? 0), 8) + Style.tone(tone, pad(status, 11))
              + pad(String((p["name"] as? String ?? "?").prefix(21)), 22) + Style.dim(p["why"] as? String ?? ""))
    }
    print("\n  \(procs.count) processes in all; `heat snapshot --json` lists every one.")
}

/// `heat ui`: open Heat.app: the installed one (~/Applications, then /Applications), else the one built
/// next to this binary (build/Heat.app beside build/heat). A HEAT_HOME set here is passed on to it.
func openApp() -> Never {
    let fm = FileManager.default
    let exe = URL(fileURLWithPath: Bundle.main.executablePath ?? CommandLine.arguments[0]).resolvingSymlinksInPath()
    let candidates = [Paths.home + "/Applications/Heat.app", "/Applications/Heat.app",
                      exe.deletingLastPathComponent().appendingPathComponent("Heat.app").path]
    guard let app = candidates.first(where: { fm.isExecutableFile(atPath: $0 + "/Contents/MacOS/Heat") }) else {
        eprint("heat: Heat.app isn't installed. Build it with `make app`, or install it with `make install`.")
        exit(1)
    }
    var args: [String] = []
    if let home = ProcessInfo.processInfo.environment["HEAT_HOME"] { args += ["--env", "HEAT_HOME=" + home] }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    p.arguments = args + [app]
    do { try p.run() } catch { eprint("heat: couldn't open \(app): \(error.localizedDescription)"); exit(1) }
    p.waitUntilExit()
    exit(p.terminationStatus)
}

var arguments = Array(CommandLine.arguments.dropFirst())
let command = arguments.isEmpty ? "status" : arguments.removeFirst()

switch command {
case "status": Status.show()
case "run": Runner.run(arguments)
case "report": Report.show(hours: arguments.first.flatMap { Double($0) } ?? 24)
case "sensors": Status.sensors()
case "snapshot": snapshot(json: arguments.contains("--json"))
case "snooze": Setup.snooze(arguments.first)
case "pause", "slow", "resume": Control.process(command, arguments.first)
case "exclude", "include": Control.name(command, arguments.first)
case "ui": openApp()
case "install": Setup.install()
case "uninstall": Setup.uninstall()
case "release-held":   // not listed: the release pass of `heat uninstall` alone, without touching launchd
    let wait = arguments.first.flatMap { Double($0) }.map { clampDouble($0, 0, 60) } ?? 10
    exit(Setup.releaseHeld(wait: wait) ? 0 : 1)
case "daemon": Daemon().run()
case "help", "-h", "--help": print(usage)
default:
    eprint("heat: unknown command '\(command)'\n")
    print(usage)
    exit(2)
}
