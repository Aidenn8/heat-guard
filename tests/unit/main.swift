import Foundation

// Paths reads HEAT_HOME once, so point it at a private folder before touching anything.
let tmp = NSTemporaryDirectory() + "heat-unit-\(getpid())"
try? FileManager.default.createDirectory(atPath: tmp, withIntermediateDirectories: true)
setenv("HEAT_HOME", tmp, 1)

func writeConfig(_ s: String) { try? s.write(toFile: Paths.config, atomically: true, encoding: .utf8) }

func configClampsHugeNumbers() {
    writeConfig(#"{"intervalSeconds":1e30,"pressurePause":1e30,"minCPUPercent":-5}"#)
    let c = Config.load()
    check(c.intervalSeconds == 300 && c.pressurePause == 4 && c.minCPUPercent == 1, "configClampsHugeNumbers")
}

func configMalformedFallsBackWithWarning() {
    writeConfig(#"{"roots":"#)
    let (c, w) = Config.loadChecked()
    check(c.intervalSeconds == Config().intervalSeconds && w != nil, "configMalformedFallsBackWithWarning")
}

func configBadBatteryOrderFallsBack() {
    writeConfig(#"{"batteryEase":30,"batteryPause":25,"batteryCalm":35}"#)
    let (c, w) = Config.loadChecked()
    check(c.batteryEase == 37 && c.batteryPause == 40 && c.batteryCalm == 35 && w != nil, "configBadBatteryOrderFallsBack")
}

func ignoreNamesAddToBuiltins() {
    writeConfig(#"{"ignoreNames":["foo"]}"#)
    let c = Config.load()
    check(c.isIgnoredName("zsh") && c.isIgnoredName("FOO") && !c.isIgnoredName("python"), "ignoreNamesAddToBuiltins")
}

func appendLineSurvivesUnwritablePath() {
    appendLine("x", to: "/nonexistent/dir/f")
    check(true, "appendLineSurvivesUnwritablePath")
}

func configKeepsFractions() {
    writeConfig(#"{"batteryEase":36.5,"intervalSeconds":2.5,"chipEase":99.5}"#)
    let c = Config.load()
    check(c.batteryEase == 36.5 && c.intervalSeconds == 2.5 && c.chipEase == 99.5, "configKeepsFractions")
}

func rootsResolveSymlinks() {
    let real = tmp + "/realdir"
    let link = tmp + "/linkdir"
    try? FileManager.default.createDirectory(atPath: real + "/sub", withIntermediateDirectories: true)
    try? FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: real)
    var c = Config()
    c.roots = [link]
    let resolved = String(cString: realpath(real, nil))
    check(c.inRoots(resolved + "/sub") && c.inRoots(resolved) && !c.inRoots(resolved + "x"), "rootsResolveSymlinks")
}

// MARK: classify, sample, snapshot

/// A fake project root under the private temp folder, resolved the way the kernel reports folders.
let desk: String = {
    let d = tmp + "/Desktop/p"
    try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return String(cString: realpath(tmp + "/Desktop", nil))
}()
let proj = desk + "/p"
let agentDir = "/opt/agent-cli/"

func fakeProc(_ pid: pid_t, _ ppid: pid_t, _ name: String, exe: String? = nil, args: [String]? = nil,
              cwd: String? = "/", tty: Bool = false, usage: Usage = Usage(cpuNs: 0, pcpuNs: 0, energyNj: 0, mem: 0)) -> Proc {
    Proc(pid: pid, ppid: ppid, pgid: pid, name: name, start: 1_000_000 + UInt64(pid), hasTTY: tty, stopped: false,
         usage: usage, exe: exe ?? "/usr/local/bin/\(name)", args: args ?? [name], cwd: cwd)
}

func table(_ ps: [Proc]) -> [pid_t: Proc] { Dictionary(uniqueKeysWithValues: ps.map { ($0.pid, $0) }) }

func testConfig() -> Config {
    var c = Config()
    c.roots = [desk]
    c.protectPaths = [agentDir]
    return c
}

func classifier(_ ps: [Proc], _ cpu: [pid_t: Double], jobs: Set<pid_t> = [], held: [HeldInfo] = [],
                cfg: Config = testConfig()) -> Classifier {
    Classifier(cfg: cfg, procs: table(ps), rates: cpu.mapValues { Rate(cpu: $0, pcore: 50, watts: $0 / 50) },
               held: held, jobPids: jobs, exempt: [], selfPids: [])
}

let agent = fakeProc(100, 1, "agent", exe: agentDir + "bin/agent", args: ["agent"], cwd: proj)

func classifyAgentShellChildIsProjectWork() {
    let zsh = fakeProc(101, 100, "zsh", exe: "/bin/zsh", args: ["/bin/zsh", "-c", "python run.py"], cwd: proj)
    let py = fakeProc(102, 101, "python3", args: ["python3", "run.py"], cwd: proj)
    let c = classifier([agent, zsh, py], [102: 150])
    check(c.verdict(102).status == .watched && c.isProject(102) == proj && c.verdict(102).canPause
          && c.verdict(100).status == .protected && c.isProject(100) == nil, "classifyAgentShellChildIsProjectWork")
}

func classifyAgentToolServerProtected() {
    let node = fakeProc(103, 100, "node", args: ["node", "server.js"], cwd: proj)
    let chrome = fakeProc(104, 103, "chrome", args: ["chrome", "--headless"], cwd: proj)
    let c = classifier([agent, node, chrome], [103: 60, 104: 80])
    let v = [c.verdict(103), c.verdict(104)]
    check(v.allSatisfy { $0.status == .protected && !$0.canPause && !$0.why.isEmpty }
          && c.isProject(103) == nil && c.isProject(104) == nil, "classifyAgentToolServerProtected")
}

func classifyMcpTokenNotPath() {
    let demo = fakeProc(110, 1, "python3", args: ["python", "/Volumes/work/mcp-demo/run.py"], cwd: proj)
    let fs = fakeProc(111, 1, "node", args: ["npx", "@modelcontextprotocol/server-fs"], cwd: proj)
    let git = fakeProc(112, 1, "uv", args: ["uvx", "mcp-server-git"], cwd: proj)
    let gh = fakeProc(113, 1, "node", args: ["node", "github-mcp", "--stdio"], cwd: proj)
    let bare = fakeProc(114, 1, "tool", args: ["tool", "mcp"], cwd: proj)
    let child = fakeProc(115, 111, "node", args: ["node", "/tmp/x/index.js"], cwd: proj)
    let rel = fakeProc(116, 1, "python3", args: ["python", "mcp-demo/run.py", "/opt/tools/github-mcp"], cwd: proj)
    let c = classifier([demo, fs, git, gh, bare, child, rel], [110: 90, 111: 90, 112: 90, 113: 90, 114: 90, 115: 90, 116: 90])
    check(c.verdict(110).status == .watched && c.verdict(116).status == .watched
          && [111, 112, 113, 114, 115].allSatisfy { c.verdict(pid_t($0)).status == .protected }, "classifyMcpTokenNotPath")
}

func classifyHeatRunChildHonoursProtection() {
    let sup = fakeProc(120, 1, "heat", args: ["heat", "run", "agent"], cwd: "/tmp")
    let a = fakeProc(121, 120, "agent", exe: agentDir + "bin/agent", args: ["agent"], cwd: "/tmp")
    let job = fakeProc(122, 1, "python3", args: ["python3", "x.py"], cwd: "/tmp/somewhere")
    let c = classifier([sup, a, job], [121: 100, 122: 100], jobs: [121, 122])
    check(c.verdict(121).status == .protected && c.isProject(121) == nil
          && c.verdict(122).status == .watched && c.isProject(122) == "/tmp/somewhere", "classifyHeatRunChildHonoursProtection")
}

func classifyOutsideAndIdle() {
    let tmpBusy = fakeProc(130, 1, "python3", args: ["python3", "a.py"], cwd: "/tmp")
    let quiet = fakeProc(131, 1, "python3", args: ["python3", "b.py"], cwd: proj)
    let c = classifier([tmpBusy, quiet], [130: 40, 131: 1])
    check(c.verdict(130).status == .outside && c.verdict(131).status == .idle
          && c.isProject(130) == nil && c.isProject(131) == nil && c.verdict(131).folder == proj, "classifyOutsideAndIdle")
}

func classifyHeldAndRules() {
    let paused = fakeProc(140, 1, "python3", cwd: proj)
    let slowed = fakeProc(141, 1, "python3", cwd: proj)
    var cfg = testConfig()
    cfg.ignoreFolders = [proj + "/skip"]
    let skipped = fakeProc(142, 1, "python3", cwd: proj + "/skip/deeper")
    let term = fakeProc(143, 1, "zsh", exe: "/bin/zsh", args: ["-zsh"], tty: true)
    let typed = fakeProc(144, 143, "python3", cwd: proj, tty: true)
    let held = [HeldInfo(pid: 140, start: paused.start, frozen: true, eased: true, manual: false),
                HeldInfo(pid: 141, start: slowed.start, frozen: false, eased: true, manual: true),
                HeldInfo(pid: 142, start: 1, frozen: true, eased: true, manual: false)]   // stale start: ignored
    let c = classifier([paused, slowed, skipped, term, typed], [140: 0, 141: 30, 142: 90, 144: 90], held: held, cfg: cfg)
    check(c.verdict(140).status == .paused && c.isProject(140) == proj
          && c.verdict(141).status == .slowed && c.verdict(141).why.contains("you")
          && c.verdict(142).status == .protected
          && c.verdict(144).status == .watched && !c.verdict(144).canPause, "classifyHeldAndRules")
}

func emptyEntriesNeverMatch() {
    var cfg = Config()
    cfg.roots = [""]
    cfg.protectPaths = [""]
    cfg.ignoreFolders = [""]
    let p = fakeProc(150, 1, "python3", cwd: "/tmp")
    let c = classifier([p], [150: 90], cfg: cfg)
    check(!cfg.inRoots("/tmp") && c.verdict(150).status == .outside, "emptyEntriesNeverMatch")
}

func projectLabelStripsHiddenWorktrees() {
    check(projectLabel("~/Desktop/p/.foo/worktrees/x/sub") == "p" && projectLabel("/a/proj") == "proj"
          && projectLabel("/a/proj/.git") == ".git", "projectLabelStripsHiddenWorktrees")
}

func samplerRatesFromCounters() {
    let a = fakeProc(160, 1, "yes", usage: Usage(cpuNs: 1_000_000_000, pcpuNs: 500_000_000, energyNj: 1_000_000_000, mem: 10))
    let b = fakeProc(160, 1, "yes", usage: Usage(cpuNs: 3_000_000_000, pcpuNs: 2_000_000_000, energyNj: 5_000_000_000, mem: 10))
    let r = Sampler.rates(from: table([a]), to: table([b]), seconds: 2)[160]
    check(r != nil && abs(r!.cpu - 100) < 0.001 && abs(r!.pcore - 75) < 0.001 && abs(r!.watts - 2) < 0.001,
          "samplerRatesFromCounters")
}

func snapshotMatchesContract() {
    let ps = [agent,
              fakeProc(170, 1, "python3", args: ["python3", "train.py"], cwd: proj,
                       usage: Usage(cpuNs: 0, pcpuNs: 0, energyNj: 0, mem: 412_000_000)),
              fakeProc(171, 1, "Safari", cwd: "/")]
    let rates: [pid_t: Rate] = [100: Rate(cpu: 3, pcore: 20, watts: 0.05),
                                170: Rate(cpu: 175.9, pcore: 67, watts: 3.05),
                                171: Rate(cpu: 12, pcore: 40, watts: 0.4)]
    var r = Reading()
    r.battery = 30.4; r.chip = 45.8; r.pressure = 0
    var pw = PowerReading(systemW: 22.3, adapterW: 90, onAC: true, charging: false, charge: 100, health: 93, cycles: 212)
    pw.batteryW = 0.69
    pw.inW = 2.8
    let sample = Sample(t: 1_795_674_438.7, reading: r, power: pw, procs: table(ps), rates: rates)
    var g = GuardState()
    g.running = true; g.pid = 100; g.level = 0; g.reason = "all clear"; g.interval = 20; g.lastCheck = 1_795_674_430.1
    var cfg = testConfig()
    cfg.ignoreNames = ["Foo"]
    let s = Snapshot.make(sample: sample, guardState: g, cfg: cfg,
                          events: [["t": 1_795_600_000.0, "text": "guard started", "kind": "info"]],
                          selfUsage: (appWatts: 0.21, appCPU: 2.4))
    let top: Set<String> = ["v", "t", "drill", "guard", "sensors", "power", "limits", "processes", "self", "events"]
    let procKeys: Set<String> = ["pid", "ppid", "name", "cmd", "folder", "project", "cpu", "pcore", "watts", "mem",
                                 "started", "status", "manual", "exempt", "canPause", "why"]
    let guardKeys: Set<String> = ["running", "pid", "level", "levelName", "reason", "levelSince", "interval",
                                  "lastCheck", "nextCheck", "snoozedUntil", "warnings"]
    let sensorKeys: Set<String> = ["battery", "batteryVirtual", "chip", "ssd", "pressure", "pressureName", "trend", "etaMinutes"]
    let powerKeys: Set<String> = ["system", "processes", "adapterWatts", "onAC", "charging", "charge", "health", "cycles",
                                  "batteryW", "inW"]
    let limitKeys: Set<String> = ["batteryCalm", "batteryEase", "batteryPause", "chipCalm", "chipEase", "pressurePause",
                                  "minCPUPercent", "roots", "ignoreNames", "protectPaths", "pressureChipMin"]
    let selfKeys: Set<String> = ["appWatts", "appCPU", "guardWatts", "guardCPU"]
    let procsOut = s["processes"] as? [[String: Any]] ?? []
    let watts = procsOut.compactMap { ($0["watts"] as? NSNumber)?.doubleValue }
    func keys(_ k: String) -> Set<String> { Set((s[k] as? [String: Any] ?? [:]).keys) }
    let py = procsOut.first { ($0["pid"] as? NSNumber)?.int32Value == 170 } ?? [:]
    let limits = s["limits"] as? [String: Any] ?? [:], power = s["power"] as? [String: Any] ?? [:]
    check(limits["ignoreNames"] as? [String] == ["Foo"] && limits["protectPaths"] as? [String] == [agentDir]
          && (limits["pressureChipMin"] as? NSNumber)?.doubleValue == 85
          && (power["batteryW"] as? NSNumber)?.doubleValue == 0.7 && (power["inW"] as? NSNumber)?.doubleValue == 2.8,
          "snapshotLimitsAndPowerAdditions")
    check(Set(s.keys) == top && s["v"] as? Int == 1 && keys("guard") == guardKeys && keys("sensors") == sensorKeys
          && keys("power") == powerKeys && keys("limits") == limitKeys && keys("self") == selfKeys
          && procsOut.count == 3 && procsOut.allSatisfy { Set($0.keys) == procKeys }
          && watts.count == 3 && watts == watts.sorted(by: >)
          && py["status"] as? String == "watched" && py["project"] as? String == "p"
          && (py["mem"] as? NSNumber)?.intValue == 412_000_000
          && JSONSerialization.isValidJSONObject(s), "snapshotMatchesContract")
}

/// The JSON type a value turns into: "bool", "number", "string", "array", "object" or "null".
/// Bool is checked by exact type first, because a Swift Bool also passes `is NSNumber`.
func jsonKind(_ v: Any) -> String {
    if v is NSNull { return "null" }
    if type(of: v) == Bool.self { return "bool" }
    if v is String { return "string" }
    if v is [Any] { return "array" }
    if v is [String: Any] { return "object" }
    if v is NSNumber || v is Int || v is Double { return "number" }
    return "?\(type(of: v))"
}

/// Every value in the snapshot has the type the page expects ("number|null" allows either).
func snapshotValueTypes() {
    let ps = [fakeProc(170, 1, "python3", args: ["python3", "train.py"], cwd: proj), fakeProc(171, 1, "Safari", cwd: nil)]
    var r = Reading()
    r.battery = 30.4; r.chip = 45.8; r.pressure = 2
    let pw = PowerReading(systemW: 22.3, adapterW: nil, onAC: false, charging: nil, charge: 80, health: 93, cycles: 212)
    let sample = Sample(t: 1_795_674_438.7, reading: r, power: pw, procs: table(ps),
                        rates: [170: Rate(cpu: 175.9, pcore: 67, watts: 3.05)])
    var g = GuardState()
    g.running = true; g.pid = 100; g.level = 1; g.reason = "battery 37.2 °C"; g.levelSince = 1_795_670_000
    g.lastCheck = 1_795_674_430.1; g.warnings = ["warning: battery warming"]; g.trend = 0.6; g.eta = 12
    g.held = [HeldInfo(pid: 170, start: ps[0].start, frozen: false, eased: true, manual: true)]
    let s = Snapshot.make(sample: sample, guardState: g, cfg: testConfig(),
                          events: [["t": 1_795_600_000.0, "text": "guard started", "kind": "info"], ["t": NSNull(), "text": "x", "kind": "info"]],
                          selfUsage: nil)
    let spec: [String: [String: String]] = [
        "": ["v": "number", "t": "number", "drill": "bool", "guard": "object", "sensors": "object", "power": "object",
             "limits": "object", "processes": "array", "self": "object", "events": "array"],
        "guard": ["running": "bool", "pid": "number|null", "level": "number", "levelName": "string", "reason": "string",
                  "levelSince": "number|null", "interval": "number", "lastCheck": "number|null", "nextCheck": "number|null",
                  "snoozedUntil": "number|null", "warnings": "array"],
        "sensors": ["battery": "number|null", "batteryVirtual": "number|null", "chip": "number|null", "ssd": "number|null",
                    "pressure": "number", "pressureName": "string", "trend": "number|null", "etaMinutes": "number|null"],
        "power": ["system": "number|null", "processes": "number", "adapterWatts": "number|null", "onAC": "bool|null",
                  "charging": "bool|null", "charge": "number|null", "health": "number|null", "cycles": "number|null",
                  "batteryW": "number|null", "inW": "number|null"],
        "limits": ["batteryCalm": "number", "batteryEase": "number", "batteryPause": "number", "chipCalm": "number",
                   "chipEase": "number", "pressurePause": "number", "minCPUPercent": "number", "roots": "array",
                   "ignoreNames": "array", "protectPaths": "array", "pressureChipMin": "number"],
        "self": ["appWatts": "number|null", "appCPU": "number|null", "guardWatts": "number|null", "guardCPU": "number|null"],
        "process": ["pid": "number", "ppid": "number", "name": "string", "cmd": "string", "folder": "string|null",
                    "project": "string|null", "cpu": "number", "pcore": "number", "watts": "number", "mem": "number",
                    "started": "number", "status": "string", "manual": "bool", "exempt": "bool", "canPause": "bool", "why": "string"],
        "event": ["t": "number|null", "text": "string", "kind": "string"],
    ]
    var bad: [String] = []
    func verify(_ o: [String: Any], _ part: String) {
        for (k, want) in spec[part] ?? [:] {
            let got = o[k].map(jsonKind) ?? "missing"
            if !want.split(separator: "|").contains(Substring(got)) { bad.append("\(part).\(k)=\(got)") }
        }
    }
    verify(s, "")
    for part in ["guard", "sensors", "power", "limits", "self"] { verify(s[part] as? [String: Any] ?? [:], part) }
    let procsOut = s["processes"] as? [[String: Any]] ?? []
    procsOut.forEach { verify($0, "process") }
    (s["events"] as? [[String: Any]] ?? []).forEach { verify($0, "event") }
    let statuses: Set<String> = ["paused", "slowed", "watched", "protected", "outside", "idle"]
    let warnings = (s["guard"] as? [String: Any])?["warnings"] as? [Any] ?? [1]
    if !procsOut.allSatisfy({ statuses.contains($0["status"] as? String ?? "") }) { bad.append("status value") }
    let lists = ["roots", "ignoreNames", "protectPaths"].map { (s["limits"] as? [String: Any])?[$0] as? [Any] ?? [1] }
    if !warnings.allSatisfy({ $0 is String }) || !lists.allSatisfy({ $0.allSatisfy { $0 is String } }) {
        bad.append("string arrays")
    }
    if !bad.isEmpty { print("      wrong types: \(bad.sorted())") }
    check(bad.isEmpty && procsOut.count == 2, "snapshotValueTypes")
}

// MARK: task 3: classify rulings, sampler edge cases, sensors

/// (a) A shell started directly by a protected program that runs a script file is a tool server.
func classifyShellScriptUnderAgentIsToolServer() {
    let server = fakeProc(180, 100, "bash", exe: "/bin/bash", args: ["bash", "/opt/tools/server.sh", "--port", "9"], cwd: proj)
    let serverChild = fakeProc(181, 180, "node", args: ["node", "index.js"], cwd: proj)
    let oneOff = fakeProc(182, 100, "zsh", exe: "/bin/zsh", args: ["/bin/zsh", "-c", "python run.py"], cwd: proj)
    let oneOffChild = fakeProc(183, 182, "python3", args: ["python3", "run.py"], cwd: proj)
    let login = fakeProc(184, 100, "bash", exe: "/bin/bash", args: ["bash", "-lc", "make"], cwd: proj)
    let make = fakeProc(185, 184, "make", args: ["make"], cwd: proj)
    let stdin = fakeProc(186, 100, "sh", exe: "/bin/sh", args: ["sh", "-s"], cwd: proj)
    let stdinChild = fakeProc(187, 186, "cc", args: ["cc", "a.c"], cwd: proj)
    let c = classifier([agent, server, serverChild, oneOff, oneOffChild, login, make, stdin, stdinChild],
                       [180: 50, 181: 90, 183: 90, 185: 90, 187: 90])
    check(c.verdict(180).status == .protected && c.verdict(181).status == .protected
          && c.isProject(180) == nil && c.isProject(181) == nil && c.verdict(181).why.contains("tool server")
          && c.verdict(183).status == .watched && c.verdict(185).status == .watched && c.verdict(187).status == .watched,
          "classifyShellScriptUnderAgentIsToolServer")
}

/// (b) The tool-server name also counts as the program's own file name, but other paths still don't.
func classifyMcpArgv0Basename() {
    let grafana = fakeProc(190, 1, "mcp-grafana", exe: "/opt/homebrew/bin/mcp-grafana",
                           args: ["/opt/homebrew/bin/mcp-grafana", "--stdio"], cwd: proj)
    let script = fakeProc(191, 1, "run.py", args: ["/Volumes/work/mcp-demo/run.py"], cwd: proj)
    let pathArg = fakeProc(192, 1, "python3", args: ["python3", "/Volumes/work/mcp-demo/run.py"], cwd: proj)
    let c = classifier([grafana, script, pathArg], [190: 90, 191: 90, 192: 90])
    check(c.verdict(190).status == .protected && c.verdict(191).status == .watched && c.verdict(192).status == .watched,
          "classifyMcpArgv0Basename")
}

/// (c) A process you resumed stays "watched" with the exempt flag, and says why the guard leaves it alone.
func classifyExemptStaysWatchedWithWhy() {
    let busy = fakeProc(200, 1, "python3", cwd: proj)
    let quiet = fakeProc(201, 1, "python3", cwd: proj)
    let c = Classifier(cfg: testConfig(), procs: table([busy, quiet]),
                       rates: [200: Rate(cpu: 150, pcore: 50, watts: 2), 201: Rate(cpu: 1, pcore: 50, watts: 0.01)],
                       held: [], jobPids: [], exempt: [HeldInfo.key(200, busy.start), HeldInfo.key(201, quiet.start)], selfPids: [])
    let v = [c.verdict(200), c.verdict(201)]
    check(v.allSatisfy { $0.status == .watched && $0.why.contains("you resumed it") && $0.why.contains("until it exits") }
          && c.isProject(200) == nil && c.isProject(201) == nil, "classifyExemptStaysWatchedWithWhy")
}

/// Rule (a) through the config's ignoreNames, and rule (e) through selfPids.
func classifyIgnoreNamesAndSelfPids() {
    var cfg = testConfig()
    cfg.ignoreNames = ["Python3"]
    let py = fakeProc(210, 1, "python3", cwd: proj)
    let me = fakeProc(211, 1, "Heat", cwd: proj)
    let helper = fakeProc(212, 1, "WebContent", cwd: proj)
    let c = Classifier(cfg: cfg, procs: table([py, me, helper]),
                       rates: [210: Rate(cpu: 90, pcore: 50, watts: 1), 211: Rate(cpu: 90, pcore: 50, watts: 1),
                               212: Rate(cpu: 90, pcore: 50, watts: 1)],
                       held: [], jobPids: [], exempt: [], selfPids: [211, 212])
    check(c.verdict(210).status == .protected && c.verdict(210).why.contains("ignoreNames") && c.isProject(210) == nil
          && c.verdict(212).status == .protected && c.verdict(212).why.contains("heat itself") && c.isProject(212) == nil
          && c.verdict(211).status == .protected && !c.verdict(212).canPause, "classifyIgnoreNamesAndSelfPids")
}

/// A prompt or editor run with `heat run` in a terminal may be slowed but not paused (it would freeze the terminal).
func classifyInteractiveToolUnderHeatRun() {
    let repl = fakeProc(220, 1, "python3", args: ["python3"], cwd: "/tmp", tty: true)
    let vim = fakeProc(221, 1, "vim", args: ["vim", "notes.md"], cwd: "/tmp", tty: true)
    let train = fakeProc(222, 1, "python3", args: ["python3", "train.py"], cwd: "/tmp", tty: true)
    let piped = fakeProc(223, 1, "python3", args: ["python3"], cwd: "/tmp", tty: false)
    let c = classifier([repl, vim, train, piped], [220: 90, 221: 90, 222: 90, 223: 90], jobs: [220, 221, 222, 223])
    check(c.pauseBlocker(220) != nil && c.pauseBlocker(221) != nil && !c.verdict(220).canPause
          && c.pauseBlocker(222) == nil && c.pauseBlocker(223) == nil && c.verdict(222).canPause
          && c.isProject(220) != nil, "classifyInteractiveToolUnderHeatRun")
}

/// A reused pid (new start time) and counters that went backwards give no rate, never a negative one.
func samplerRatesSkipReusedPidAndBackwardCounters() {
    func u(_ cpu: UInt64, _ e: UInt64) -> Usage { Usage(cpuNs: cpu, pcpuNs: cpu / 2, energyNj: e, mem: 1) }
    let old = [fakeProc(230, 1, "a", usage: u(5_000_000_000, 9_000_000_000)),
               fakeProc(231, 1, "b", usage: u(5_000_000_000, 9_000_000_000)),
               fakeProc(232, 1, "c", usage: u(1_000_000_000, 9_000_000_000))]
    let reused = Proc(pid: 230, ppid: 1, pgid: 230, name: "a", start: 42, hasTTY: false, stopped: false,
                      usage: u(9_000_000_000, 19_000_000_000))
    let backwards = fakeProc(231, 1, "b", usage: u(1_000_000_000, 9_500_000_000))
    let energyBack = fakeProc(232, 1, "c", usage: u(2_000_000_000, 1_000_000_000))
    let r = Sampler.rates(from: table(old), to: table([reused, backwards, energyBack]), seconds: 1)
    check(r[230] == nil && r[231] == nil && r[232] != nil && abs(r[232]!.cpu - 100) < 0.001 && r[232]!.watts == 0
          && r.values.allSatisfy { $0.cpu >= 0 && $0.watts >= 0 && $0.pcore >= 0 }, "samplerRatesSkipReusedPidAndBackwardCounters")
}

/// (d) When the cached sensor list gives no readings, list the sensors again (at most once a minute).
func sensorsRelistWhenEmpty() {
    var r = Relister(minGap: 60)
    var attempts = 0, relists = 0
    let first: [Int] = r.read(now: 1000, { attempts += 1; return attempts >= 2 ? [1] : [] }, relist: { relists += 1 })
    let soon: [Int] = r.read(now: 1010, { [] }, relist: { relists += 1 })
    let fine: [Int] = r.read(now: 1020, { [7] }, relist: { relists += 1 })
    let later: [Int] = r.read(now: 1100, { [] }, relist: { relists += 1 })
    check(first == [1] && attempts == 2 && soon.isEmpty && fine == [7] && later.isEmpty && relists == 2, "sensorsRelistWhenEmpty")
}

// MARK: task 3: trend, snooze, log file, requests, config edits

func trendSlopeAndEta() {
    // Rising 1 °C per 10 min, read every 20 s for 10 min.
    let pts = (0...30).map { i -> (t: Double, c: Double) in let t = Double(i) * 20; return (t: 1_795_000_000 + t, c: 34 + t / 600) }
    let s = Trend.slope(pts)
    let eta = Trend.eta(current: 35, slope: s ?? 0, limit: 37)
    check(s != nil && abs(s! - 1.0) <= 0.05 && eta != nil && abs(eta! - 20) <= 1, "trendSlopeAndEta")
}

func trendNeedsEnoughData() {
    let few = (0..<4).map { (t: Double($0) * 120, c: 30 + Double($0)) }
    let short = (0..<10).map { (t: Double($0) * 10, c: 30 + Double($0)) }   // 90 s
    let flat = (0..<10).map { (t: Double($0) * 30, c: 30.0) }
    check(Trend.slope(few) == nil && Trend.slope(short) == nil && Trend.slope(flat) == 0
          && Trend.eta(current: 30, slope: 0, limit: 37) == nil && Trend.eta(current: 30, slope: -1, limit: 37) == nil
          && Trend.eta(current: 38, slope: 1, limit: 37) == nil, "trendNeedsEnoughData")
}

/// Warn only when all three hold: within 2 °C of calm, rising ≥ 0.5 °C per 10 min, the slow-down limit ≤ 15 min away.
func trendWarningThresholds() {
    let w = Trend.warning(battery: 36.2, slope: 0.6, calm: 35, ease: 37)        // 13 min away
    let far = Trend.warning(battery: 34.0, slope: 0.6, calm: 35, ease: 37)      // 50 min away
    let cool = Trend.warning(battery: 32.9, slope: 4.0, calm: 35, ease: 37)     // fast, but under calm - 2
    let slow = Trend.warning(battery: 36.8, slope: 0.4, calm: 35, ease: 37)     // close, but barely rising
    let over = Trend.warning(battery: 37.5, slope: 1.0, calm: 35, ease: 37)     // already slowing jobs
    let none = Trend.warning(battery: 36.5, slope: nil, calm: 35, ease: 37)
    check(w != nil && w!.contains("0.6 °C per 10 min") && w!.contains("in about 13 min") && w!.contains("37 °C")
          && far == nil && cool == nil && slow == nil && over == nil && none == nil, "trendWarningThresholds")
}

/// `heat snooze 99999999` is capped at 24 h, and bad values are refused before anything is written.
func snoozeCapped() {
    let now = Date().timeIntervalSince1970
    guard let m = Snooze.minutes("99999999") else { check(false, "snoozeCapped (refused a big number)"); return }
    Snooze.set(minutes: m)
    let until = Snooze.until().timeIntervalSince1970
    // What is written, not only what is read back (reading caps too): each layer is checked on its own.
    let written = (try? String(contentsOfFile: Paths.snooze, encoding: .utf8)).flatMap { Double($0) } ?? .infinity
    Snooze.set(minutes: 99_999_999)
    let writtenBySet = (try? String(contentsOfFile: Paths.snooze, encoding: .utf8)).flatMap { Double($0) } ?? .infinity
    let ok = m == Snooze.maxMinutes && written <= now + 24 * 3600 + 5 && writtenBySet <= now + 24 * 3600 + 5
        && until <= now + 24 * 3600 + 5 && until >= now + 24 * 3600 - 5
    // An older version could have written a huge value: reading it is capped too.
    try? String(now + 1e9).write(toFile: Paths.snooze, atomically: true, encoding: .utf8)
    let readCapped = Snooze.until().timeIntervalSince1970 <= now + 24 * 3600 + 5
    Snooze.set(minutes: 0)
    check(ok && readCapped && Snooze.until() < Date() && Snooze.minutes(nil) == 30 && Snooze.minutes("off") == 0
          && Snooze.minutes("0") == 0 && Snooze.minutes("-5") == nil && Snooze.minutes("nan") == nil
          && Snooze.minutes("inf") == nil && Snooze.minutes("abc") == nil && Snooze.minutes("45") == 45, "snoozeCapped")
}

/// Rows from an old 13-column log.1.csv and a new log.csv (with an old row left in it) read by header name.
func csvReadsOldAndNewHeaders() {
    let oldHeader = "time,level,pressure,chip_c,ssd_c,battery_c,battery_virtual_c,on_ac,charge_pct,eased,paused,top_process,top_cpu_pct"
    try? (oldHeader + "\n1000,0,1,70.5,40.0,31.2,39.0,1,100,0,0,Safari,40\n1020,2,3,99.0,,,,0,55,1,2,yes,98\n")
        .write(toFile: Paths.oldLog, atomically: true, encoding: .utf8)
    // log.csv still has the old header: preparing it switches to the new header and keeps its rows.
    try? (oldHeader + "\n1040,1,2,80.0,41.0,36.5,44.0,1,90,3,0,make,250\n").write(toFile: Paths.log, atomically: true, encoding: .utf8)
    LogFile.prepare()
    let firstLine = (try? String(contentsOfFile: Paths.log, encoding: .utf8))?.split(separator: "\n").first.map(String.init)
    var row = LogRow(t: 1060, level: 2, pressure: 3)
    row.chip = 101.26; row.battery = 40.1; row.onAC = false; row.charge = 80; row.eased = 1; row.paused = 2
    row.top = "python3,x"; row.topCPU = 175.9; row.systemW = 22.34; row.topW = 3.051; row.topPcore = 66.6; row.trend = 0.62
    LogFile.append(row)
    let rows = LogFile.rows(since: 1010)
    let all = LogFile.rows(since: 0)
    let new = rows.last
    let mid = rows.first { $0.t == 1040 }
    let ok = firstLine == LogFile.header && LogFile.header.hasPrefix(oldHeader + ",")
        && LogFile.header.hasSuffix("system_w,top_w,top_pcore_pct,trend_c_per_10min")
        && all.count == 4 && rows.map(\.t) == [1020, 1040, 1060]
        && rows[0].battery == nil && rows[0].paused == 2 && rows[0].top == "yes" && rows[0].topCPU == 98 && rows[0].onAC == false
        && mid?.battery == 36.5 && mid?.eased == 3 && mid?.systemW == nil && mid?.trend == nil
        && new?.systemW == 22.3 && new?.topW == 3.05 && new?.topPcore == 67 && new?.trend == 0.62
        && new?.top == "python3 x" && new?.chip == 101.3 && new?.level == 2 && new?.onAC == false && new?.charge == 80
    // Columns are found by name, whatever their order.
    let shuffled = LogFile.parse("level,time,battery_c\n1,5000,33.3\n", since: 0)
    check(ok && shuffled.count == 1 && shuffled[0].t == 5000 && shuffled[0].battery == 33.3 && shuffled[0].level == 1,
          "csvReadsOldAndNewHeaders")
    unlink(Paths.log); unlink(Paths.oldLog)
}

func requestsDrainReadsDeletesAndSkipsStale() {
    let id = Requests.write("pause", pid: 4321, start: 99, minutes: nil)
    _ = Requests.write("snooze", pid: nil, start: nil, minutes: 45)
    _ = Requests.write("slow", pid: 77, start: 1, minutes: nil, t: Date().timeIntervalSince1970 - 120)   // too old
    try? "{not json".write(toFile: Paths.requests + "/1-bad.json", atomically: true, encoding: .utf8)
    let got = Requests.drain()
    let left = ((try? FileManager.default.contentsOfDirectory(atPath: Paths.requests)) ?? []).filter { $0.hasSuffix(".json") }
    let again = Requests.drain()
    let pause = got.first { $0.action == "pause" }
    Requests.reply(id ?? "x", ok: false, text: "Can't pause it")
    let answer = Requests.outcome(id ?? "x", timeout: 0.5)
    check(id != nil && got.count == 2 && pause?.pid == 4321 && pause?.start == 99 && pause?.id == id
          && got.first { $0.action == "snooze" }?.minutes == 45 && left.isEmpty && again.isEmpty
          && answer?.ok == false && answer?.text == "Can't pause it" && Requests.outcome(id ?? "x", timeout: 0.1) == nil,
          "requestsDrainReadsDeletesAndSkipsStale")
}

/// A guard that doesn't record its start time is an older version: it would die from SIGUSR1, so it is never sent one.
/// One that does gets the request and the signal.
func requestsSubmitSignalsOnlyANewGuard() {
    unlink(Paths.state)
    let noGuard = Requests.submit("pause", pid: getpid())
    var child: pid_t = 0
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
    guard posix_spawn(&child, "/bin/sleep", nil, nil, argv, environ) == 0, let p = Procs.get(child) else {
        check(false, "requestsSubmitSignalsOnlyANewGuard (spawn)"); return
    }
    var st: Int32 = 0
    var reaped: pid_t = 0
    // Only an unreaped child can be signalled safely: once reaped, its pid may belong to someone else.
    defer { if reaped != child { kill(child, SIGKILL); waitpid(child, &st, 0) } }
    let base: [String: Any] = ["updated": Date().timeIntervalSince1970, "interval": 20, "pid": child, "level": 0, "reason": "all clear"]
    writeJSON(base, Paths.state)
    let old = Requests.submit("pause", pid: getpid())
    usleep(100_000)
    let early = waitpid(child, &st, WNOHANG)
    if early == child { reaped = child }
    let oldAlive = early == 0
    var withStart = base
    withStart["daemonStart"] = p.start
    writeJSON(withStart, Paths.state)
    let new = Requests.submit("resume", pid: getpid())
    for _ in 0..<50 where reaped == 0 { reaped = waitpid(child, &st, WNOHANG); if reaped == 0 { usleep(20_000) } }
    let queued = Requests.drain()
    unlink(Paths.state)
    check(!noGuard && !old && oldAlive && new && reaped == child && (st & 0x7f) == SIGUSR1
          && queued.count == 1 && queued[0].action == "resume" && queued[0].pid == getpid(), "requestsSubmitSignalsOnlyANewGuard")
}

func configExcludeInclude() {
    writeConfig(#"{"roots":["/x"],"intervalSeconds":5,"ignoreNames":["foo"]}"#)
    let a = Config.editIgnoreNames("Bar", add: true)
    let dup = Config.editIgnoreNames("BAR", add: true)
    let b = Config.editIgnoreNames("foo", add: false)
    let shell = Config.editIgnoreNames("zsh", add: false)
    let c = Config.load()
    let o = readJSON(Paths.config) as? [String: Any] ?? [:]
    writeConfig(#"{"roots":"#)
    let broken = Config.editIgnoreNames("baz", add: true)
    let untouched = (try? String(contentsOfFile: Paths.config, encoding: .utf8)) == #"{"roots":"#
    unlink(Paths.config)
    let fresh = Config.editIgnoreNames("qux", add: true)
    let freshNames = Config.load().ignoreNames
    unlink(Paths.config)
    check(a.ok && dup.ok && b.ok && !shell.ok && c.ignoreNames == ["Bar"] && c.roots == ["/x"] && c.intervalSeconds == 5
          && (o["intervalSeconds"] as? NSNumber)?.intValue == 5 && !broken.ok && untouched && fresh.ok && freshNames == ["qux"],
          "configExcludeInclude")
}

func guardStateLiveWhenStaleButAlive() {
    var child: pid_t = 0
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
    guard posix_spawn(&child, "/bin/sleep", nil, nil, argv, environ) == 0, let p = Procs.get(child) else {
        check(false, "guardStateLiveWhenStaleButAlive (spawn)"); return
    }
    defer { kill(child, SIGKILL); var st: Int32 = 0; waitpid(child, &st, 0) }
    let old = Date().timeIntervalSince1970 - 3600
    func state(_ extra: [String: Any]) -> GuardState? {
        var o: [String: Any] = ["updated": old, "interval": 20, "pid": child, "level": 0, "reason": "all clear"]
        for (k, v) in extra { o[k] = v }
        writeJSON(o, Paths.state)
        return GuardState.load()
    }
    let live = state(["daemonStart": p.start])
    let wrongStart = state(["daemonStart": p.start + 1])
    let legacyStale = state([:])
    let legacyFresh = state(["updated": Date().timeIntervalSince1970])
    unlink(Paths.state)
    check(live?.running == true && live?.pid == child && wrongStart?.running == false
          && legacyStale?.running == false && legacyFresh?.running == true && GuardState.load() == nil,
          "guardStateLiveWhenStaleButAlive")
}

func eventsTailKinds() {
    let lines = (0..<250).map { "2026-11-26 01:00:00 tick \($0)\n" }.joined()
        + "2026-11-26 01:00:01 OK → EASE: battery 37.2 °C; slowed 1, paused 0\n"
        + "2026-11-26 01:00:02 warning: battery sensor missing for 3 checks\n"
    try? lines.write(toFile: Paths.events, atomically: true, encoding: .utf8)
    let ev = Events.tail(200)
    let kinds = ev.suffix(3).compactMap { $0["kind"] as? String }
    check(ev.count == 200 && kinds == ["info", "action", "warn"] && (ev.last?["t"] as? Double ?? 0) > 1_700_000_000
          && ev.last?["text"] as? String == "warning: battery sensor missing for 3 checks", "eventsTailKinds")
    unlink(Paths.events)
}

// MARK: task 4: report, heat run hold-off, review fixes

/// The report counts slowed and paused jobs from the eased/paused columns, not from the level:
/// PAUSE with nothing to pause is "paused 0 jobs".
func reportCountsFromColumns() {
    var cfg = Config()
    cfg.intervalSeconds = 20
    func row(_ i: Int, level: Int, eased: Int, paused: Int) -> LogRow {
        var r = LogRow(t: 1_795_000_000 + Double(i) * 20, level: level, pressure: 0)
        (r.battery, r.chip, r.eased, r.paused) = (30, 50, eased, paused)
        return r
    }
    let idle = (0..<6).map { row($0, level: 2, eased: 0, paused: 0) }
    let a = Report.lines(rows: idle, hours: 1, cfg: cfg).joined(separator: "\n")
    // Two separate pauses (up to 2 jobs at once, 4 checks = 80 s), and two short spells of slowing.
    let paused = [0, 2, 2, 0, 1, 1, 0, 0], eased = [1, 0, 0, 1, 0, 0, 0, 0]
    var rows = paused.indices.map { row($0, level: paused[$0] > 0 ? 2 : 1, eased: eased[$0], paused: paused[$0]) }
    rows[2].systemW = 23.4
    rows[3].systemW = 10.0
    (rows[1].top, rows[1].topW, rows[1].topCPU) = ("python3", 3.05, 180)
    (rows[4].top, rows[4].topW, rows[4].topCPU) = ("yes", 1.2, 100)
    let b = Report.lines(rows: rows, hours: 1, cfg: cfg).joined(separator: "\n")
    let ok = a.contains("paused 0 jobs") && a.contains("slowed 0 jobs") && !a.contains("Power")
        && b.contains("paused 2 jobs, 2 times, 1 min") && b.contains("slowed 1 job, 2 times, under a minute")
        && b.contains("23.4 W") && b.contains("python3, 3.05 W") && b.contains("guard watched")
    if !ok { print("      report was:\n\(a)\n---\n\(b)") }
    check(ok, "reportCountsFromColumns")
}

/// A `heat run` supervisor records when it last passed a signal on; the guard holds off for 3 s after it.
/// Job files keep the fields older guards read, and older files (without the time) still read.
func jobsRecordLastForward() {
    Jobs.add(Job(pid: 4242, start: 7, cmd: "make", cwd: "/tmp"))
    let before = Jobs.list().first { $0.pid == 4242 }
    var j = before ?? Job(pid: 4242, start: 7, cmd: "make", cwd: "/tmp")
    j.lastForward = 1000
    Jobs.add(j)
    let after = Jobs.list().first { $0.pid == 4242 }
    let raw = readJSON(Jobs.file(4242)) as? [String: Any] ?? [:]
    let leftovers = ((try? FileManager.default.contentsOfDirectory(atPath: Paths.jobs)) ?? []).filter { $0 != "4242.json" }
    Jobs.remove(4242)
    check(before != nil && before?.lastForward == nil && after?.lastForward == 1000 && after?.cmd == "make"
          && Set(["pid", "start", "cmd", "cwd", "lastForward"]).isSubset(of: Set(raw.keys)) && leftovers.isEmpty
          && Job.holdOff == 3 && after?.signalledRecently(now: 1002.5) == true
          && after?.signalledRecently(now: 1003.5) == false && after?.signalledRecently(now: 900) == false
          && before?.signalledRecently(now: 1000) == false, "jobsRecordLastForward")
}

/// A process is forgotten only when it has certainly exited: a pid that can't be read (launchd, pid 1,
/// belongs to root) is not gone, and neither is a live one.
func procsIsGoneNeverForgets() {
    var child: pid_t = 0
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
    guard posix_spawn(&child, "/bin/sleep", nil, nil, argv, environ) == 0, let p = Procs.get(child) else {
        check(false, "procsIsGoneNeverForgets (spawn)"); return
    }
    let live = Procs.isGone(child, start: p.start)
    let otherRun = Procs.isGone(child, start: p.start + 1)
    let unreadable = Procs.get(1) == nil
    let launchd = Procs.isGone(1, start: 12345)
    kill(child, SIGKILL)
    var st: Int32 = 0
    waitpid(child, &st, 0)
    let exited = Procs.isGone(child, start: p.start)
    check(!live && otherRun && unreadable && !launchd && exited && Procs.isGone(0, start: 1) && Procs.isGone(-3, start: 1),
          "procsIsGoneNeverForgets")
}

/// `bash -o pipefail -c '…'` runs a command, not a script: option values are not script files.
func runsScriptSkipsOptionValues() {
    let command = [["bash", "-o", "pipefail", "-c", "make"], ["bash", "-eo", "pipefail", "-c", "make"],
                   ["bash", "-oe", "pipefail", "-c", "make"], ["zsh", "+o", "nomatch", "-c", "make"],
                   ["bash", "-O", "extglob", "-c", "make"], ["bash", "--rcfile", "/x/rc", "-i"],
                   ["bash", "--init-file", "/x/rc"], ["bash", "-o", "vi"], ["sh", "-s", "a"]]
    let script = [["bash", "/opt/tools/server.sh"], ["bash", "-o", "pipefail", "/opt/tools/server.sh"],
                  ["bash", "-O", "extglob", "run.sh", "-c"], ["bash", "--rcfile", "/x/rc", "serve.sh"],
                  ["zsh", "-e", "--", "serve.zsh"], ["bash", "--norc", "serve.sh"]]
    let wrong = command.filter { Classifier.runsScript($0) } + script.filter { !Classifier.runsScript($0) }
    if !wrong.isEmpty { print("      misread: \(wrong)") }
    check(wrong.isEmpty, "runsScriptSkipsOptionValues")
}

/// Clock times ("14:05") use a fixed locale, so the Mac's region settings can't change them.
func clockTimeIsPosix() {
    let s = clockTime(Date(timeIntervalSince1970: 1_795_674_438))
    check(clockFormat.locale.identifier == "en_US_POSIX" && clockFormat.dateFormat == "HH:mm"
          && s.count == 5 && s.allSatisfy { $0.isNumber || $0 == ":" }, "clockTimeIsPosix")
}

/// A change in the guard's folder (state.json or held.json written) is not a config change; an edited,
/// replaced, new or removed config.json is.
func configWatchIgnoresOtherFiles() {
    let s = "11:300:1.5"
    let own = Config.watchAction(current: s, loaded: s, watched: s, watching: true)
    let edited = Config.watchAction(current: "11:310:2.0", loaded: s, watched: s, watching: true)
    let editedSince = Config.watchAction(current: "11:310:2.0", loaded: "11:310:2.0", watched: s, watching: true)
    let replaced = Config.watchAction(current: "12:300:3.0", loaded: s, watched: s, watching: true)
    let appeared = Config.watchAction(current: s, loaded: nil, watched: nil, watching: false)
    let removed = Config.watchAction(current: nil, loaded: s, watched: s, watching: true)
    let stillGone = Config.watchAction(current: nil, loaded: nil, watched: nil, watching: false)
    check(!own.check && !own.rewatch && edited.check && !edited.rewatch && !editedSince.check && !editedSince.rewatch
          && replaced.check && replaced.rewatch && appeared.check && appeared.rewatch && removed.check
          && !stillGone.check && !stillGone.rewatch, "configWatchIgnoresOtherFiles")
}

/// Processes you resumed are kept in exempt.json ("pid:start"), so a restart of the guard doesn't hold
/// them again; ones that have certainly exited are dropped, ones that can't be read are kept.
func exemptListPersistsAndPrunes() {
    var child: pid_t = 0
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
    guard posix_spawn(&child, "/bin/sleep", nil, nil, argv, environ) == 0, let p = Procs.get(child) else {
        check(false, "exemptListPersistsAndPrunes (spawn)"); return
    }
    defer { kill(child, SIGKILL); var st: Int32 = 0; waitpid(child, &st, 0) }
    let live = HeldInfo.key(child, p.start), reused = HeldInfo.key(child, p.start + 1), root = HeldInfo.key(1, 5)
    let saved = ExemptList.save([live, reused, root, "junk", "-4:1"])
    let loaded = ExemptList.load()
    let pruned = ExemptList.live(loaded)
    try? "{oops".write(toFile: Paths.exempt, atomically: true, encoding: .utf8)
    let unreadable = ExemptList.load()
    unlink(Paths.exempt)
    check(saved && loaded.contains(live) && pruned == [live, root] && unreadable.isEmpty && ExemptList.load().isEmpty,
          "exemptListPersistsAndPrunes")
}

/// The guard runs at normal priority (requests answered at once even when the Mac is busy), with
/// low-priority disk access.
func launchAgentRunsAtStandardPriority() {
    let p = LaunchAgent.plist(bin: "/x/bin/heat", root: "/x")
    check(p.contains("<key>ProcessType</key><string>Standard</string>") && !p.contains("Background")
          && p.contains("<key>LowPriorityIO</key><true/>") && p.contains("<string>/x/bin/heat</string><string>daemon</string>")
          && p.contains("<key>HEAT_HOME</key><string>/x</string>"), "launchAgentRunsAtStandardPriority")
}

/// `heat status`'s busy list: most watts first, with watts, P-core share and the guard's verdict.
func busyListHasWattsAndStatus() {
    let a = fakeProc(240, 1, "python3", args: ["python3", "train.py"], cwd: proj)
    let b = fakeProc(241, 1, "Safari", cwd: "/")
    let idle = fakeProc(242, 1, "cat", cwd: proj)
    let c = Classifier(cfg: testConfig(), procs: table([a, b, idle]),
                       rates: [240: Rate(cpu: 150, pcore: 67, watts: 1.5), 241: Rate(cpu: 40, pcore: 20, watts: 2.5),
                               242: Rate(cpu: 1, pcore: 0, watts: 0.01)],
                       held: [HeldInfo(pid: 240, start: a.start, frozen: true, eased: true, manual: false)],
                       jobPids: [], exempt: [], selfPids: [])
    let busy = c.busy()
    let first = busy.first ?? [:], second = busy.dropFirst().first ?? [:]
    check(busy.count == 2 && first["name"] as? String == "Safari" && first["project"] as? Bool == false
          && second["status"] as? String == "paused" && second["project"] as? Bool == true
          && (second["watts"] as? NSNumber)?.doubleValue == 1.5 && (second["pcore"] as? NSNumber)?.doubleValue == 67
          && second["cmd"] as? String == "python3 train.py" && second["folder"] as? String == proj,
          "busyListHasWattsAndStatus")
}

/// `heat run` passes the job's exit code through (128 + the signal that ended it), and gives an error
/// rather than a made-up 0 when the status can't be read (here: a pid that isn't its child).
func childWaitReportsCodesAndErrors() {
    func run(_ script: String, stopFor: useconds_t = 0) -> (code: Int32?, error: Int32, seconds: Double) {
        var pid: pid_t = 0
        let argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sh"), strdup("-c"), strdup(script), nil]
        guard posix_spawn(&pid, "/bin/sh", nil, nil, argv, environ) == 0 else { return (nil, -1, 0) }
        if stopFor > 0 {   // being stopped (as the guard pauses a job) is not ending
            usleep(100_000)
            kill(pid, SIGSTOP)
            Thread { usleep(stopFor); kill(pid, SIGCONT) }.start()
        }
        let t0 = Date()
        let r = ChildWait.exitCode(pid)
        return (r.code, r.error, Date().timeIntervalSince(t0))
    }
    let seven = run("exit 7"), killed = run("kill -TERM $$"), paused = run("sleep 0.3; exit 4", stopFor: 600_000)
    let notMine = ChildWait.exitCode(1)
    check(seven.code == 7 && seven.error == 0 && killed.code == 143 && paused.code == 4 && paused.seconds >= 0.5
          && notMine.code == nil && notMine.error == ECHILD, "childWaitReportsCodesAndErrors")
}

configClampsHugeNumbers()
configKeepsFractions()
rootsResolveSymlinks()
configMalformedFallsBackWithWarning()
configBadBatteryOrderFallsBack()
ignoreNamesAddToBuiltins()
appendLineSurvivesUnwritablePath()
classifyAgentShellChildIsProjectWork()
classifyAgentToolServerProtected()
classifyMcpTokenNotPath()
classifyHeatRunChildHonoursProtection()
classifyOutsideAndIdle()
classifyHeldAndRules()
emptyEntriesNeverMatch()
projectLabelStripsHiddenWorktrees()
samplerRatesFromCounters()
snapshotMatchesContract()
snapshotValueTypes()
guardStateLiveWhenStaleButAlive()
eventsTailKinds()
classifyShellScriptUnderAgentIsToolServer()
classifyMcpArgv0Basename()
classifyExemptStaysWatchedWithWhy()
classifyIgnoreNamesAndSelfPids()
classifyInteractiveToolUnderHeatRun()
samplerRatesSkipReusedPidAndBackwardCounters()
sensorsRelistWhenEmpty()
trendSlopeAndEta()
trendNeedsEnoughData()
trendWarningThresholds()
snoozeCapped()
csvReadsOldAndNewHeaders()
requestsDrainReadsDeletesAndSkipsStale()
requestsSubmitSignalsOnlyANewGuard()
configExcludeInclude()
reportCountsFromColumns()
jobsRecordLastForward()
procsIsGoneNeverForgets()
runsScriptSkipsOptionValues()
clockTimeIsPosix()
configWatchIgnoresOtherFiles()
exemptListPersistsAndPrunes()
launchAgentRunsAtStandardPriority()
busyListHasWattsAndStatus()
childWaitReportsCodesAndErrors()
appSupportTests()
guardFixTests()
finalFixTests()

try? FileManager.default.removeItem(atPath: tmp)
exit(failures == 0 ? 0 : 1)
