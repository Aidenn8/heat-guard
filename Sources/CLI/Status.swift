import Foundation

enum Style {
    static let on = isatty(1) != 0
    static func c(_ code: String, _ s: String) -> String { on ? "\u{1B}[\(code)m\(s)\u{1B}[0m" : s }
    static func bold(_ s: String) -> String { c("1", s) }
    static func dim(_ s: String) -> String { c("2", s) }
    /// tone 0 = good (green), 1 = watch (yellow), 2 = bad (red)
    static func tone(_ t: Int, _ s: String) -> String { c(t >= 2 ? "31" : t == 1 ? "33" : "32", s) }
}

enum Status {
    /// The daemon's latest state, if it is running: the same process that wrote it is alive (however
    /// old the report, e.g. just after the Mac woke), or, for an older guard, it reported recently.
    static func liveState() -> [String: Any]? {
        guard let s = readJSON(Paths.state) as? [String: Any], let pid = (s["pid"] as? NSNumber)?.int32Value else { return nil }
        let interval = (s["interval"] as? NSNumber)?.doubleValue ?? 20
        guard GuardState.isLive(pid: pid, daemonStart: (s["daemonStart"] as? NSNumber)?.uint64Value,
                                updated: (s["updated"] as? NSNumber)?.doubleValue, interval: interval,
                                now: Date().timeIntervalSince1970) else { return nil }
        return s
    }

    static func show() {
        let (cfg, warning) = Config.loadChecked()
        if let s = liveState() {
            render(s, running: true, cfg: cfg)   // a running guard lists the config warning itself
        } else {
            var s = oneOffSample(cfg)
            if let warning { s["warnings"] = [warning] }
            render(s, running: false, cfg: cfg)
        }
    }

    /// A reading taken by this command itself (two samples a second apart), for when the guard isn't running.
    static func oneOffSample(_ cfg: Config) -> [String: Any] {
        let sampler = Sampler()
        _ = sampler.sample()
        usleep(1_000_000)
        let sample = sampler.sample()
        let c = Classifier(cfg: cfg, procs: sample.procs, rates: sample.rates, held: [],
                           jobPids: Jobs.descendants(sample.procs, Jobs.list()), exempt: [], selfPids: [getpid()])
        var s = sample.reading.dict
        s["busy"] = c.busy()
        s["systemW"] = sample.power.systemW.map(round1) ?? NSNull()
        s["level"] = -1
        return s
    }

    private static func row(_ label: String, _ value: Double?, _ band: (String, Int)?, _ note: String) {
        guard let value, let band else { print("  " + pad(label, 9) + Style.dim("no reading")); return }
        let v = pad(String(format: "%.1f °C", value), 9)
        print("  " + pad(label, 9) + v + Style.tone(band.1, pad(band.0, 9)) + Style.dim(note))
    }

    static func render(_ s: [String: Any], running: Bool, cfg: Config) {
        let level = s["level"] as? Int ?? -1
        let reason = s["reason"] as? String ?? ""
        let now = Date().timeIntervalSince1970
        if running {
            let ago = Int(now - ((s["updated"] as? NSNumber)?.doubleValue ?? now))
            let interval = (s["interval"] as? NSNumber)?.doubleValue ?? cfg.intervalSeconds
            let last = Double(ago) > 3 * interval + 5 ? "last \(ago) s ago, checking again shortly" : "last \(ago) s ago"
            let head: String
            switch level {
            case 2: head = Style.tone(2, "PAUSING project jobs") + ": \(reason)"
            case 1: head = Style.tone(1, "SLOWING project jobs") + ": \(reason)"
            default: head = Style.tone(0, reason == "snoozed" ? "SNOOZED" : "ALL CLEAR")
            }
            print(Style.bold("heat guard") + " · on, checks every \(Int(cfg.intervalSeconds)) s (\(last)) · " + head)
        } else {
            print(Style.bold("heat guard") + " · " + Style.tone(2, "NOT RUNNING") + " (start it with `heat install`) · reading taken just now")
        }
        print()

        let battery = s["battery"] as? Double, chip = s["chip"] as? Double, ssd = s["ssd"] as? Double
        row("Battery", battery, battery.map { b in
            b < cfg.batteryCalm ? ("fine", 0) : b < cfg.batteryEase ? ("warm", 1) : b < cfg.batteryPause ? ("hot", 1) : ("too hot", 2)
        }, String(format: "heat is what wears a battery out; jobs slow at %.0f °C, pause at %.0f °C", cfg.batteryEase, cfg.batteryPause))
        row("Chip", chip, chip.map { c in
            c < 70 ? ("cool", 0) : c < cfg.chipCalm ? ("normal", 0) : c < cfg.chipEase ? ("hot", 1) : ("very hot", 2)
        }, "up to ~105 °C is normal under load; macOS slows the chip itself to protect it")
        row("SSD", ssd, ssd.map { c in c < 60 ? ("fine", 0) : c < 70 ? ("warm", 1) : ("hot", 2) }, "")

        let pressure = s["pressure"] as? Int ?? -1
        let pnotes = ["not throttling", "throttling a little", "trimming speed to stay cool (routine under load)",
                      "throttling hard", "about to force the Mac to sleep"]
        let pnote = pnotes.indices.contains(pressure) ? pnotes[pressure] : "unknown"
        let ptone = pressure >= cfg.pressurePause ? 2 : pressure == 2 ? 1 : 0
        print("  " + pad("macOS", 9) + Style.tone(ptone, pad(ThermalPressure.name(pressure), 18)) + Style.dim(pnote))

        var power: [String] = []
        if let w = (s["systemW"] as? NSNumber)?.doubleValue { power.append(String(format: "Mac drawing %.1f W", w)) }
        if let ac = s["onAC"] as? Bool { power.append(ac ? ((s["charging"] as? Bool ?? false) ? "plugged in, charging" : "plugged in") : "on battery") }
        if let pct = s["charge"] as? Int { power.append("\(pct)%") }
        if let nominal = BatteryPack.int("NominalChargeCapacity"), let design = BatteryPack.int("DesignCapacity"), design > 0 {
            let cycles = BatteryPack.int("CycleCount").map { " after \($0) cycles" } ?? ""
            power.append("battery holds \(Int((Double(nominal) / Double(design) * 100).rounded()))% of its original charge\(cycles)")
        }
        print("  " + pad("Power", 9) + power.joined(separator: " · "))

        let warnings = (s["warnings"] as? [Any])?.compactMap { $0 as? String } ?? []
        for w in warnings { print("  " + Style.tone(1, "! ") + w) }

        let busy = (s["busy"] as? [[String: Any]]) ?? []
        if !busy.isEmpty {
            print("\n  Busy right now " + Style.dim("(● = project work the guard watches; P-core = share of its time on the fast cores)"))
            print("    " + Style.dim(pad("NAME", 23) + pad("  CPU", 7) + pad("  WATTS", 9) + pad("P-CORE", 8) + pad("STATUS", 11) + "PROJECT"))
            for b in busy {
                func num(_ k: String) -> Double? { (b[k] as? NSNumber)?.doubleValue }
                let project = b["project"] as? Bool ?? false
                let name = pad(String((b["name"] as? String ?? "?").prefix(22)), 23)
                let cpu = pad(String(format: "%4.0f%%", num("cpu") ?? 0), 7)
                let watts = pad(num("watts").map { String(format: "%5.2f W", $0) } ?? "", 9)   // older guards: no watts
                let pcore = pad(num("pcore").map { String(format: "%4.0f%%", $0) } ?? "", 8)
                let status = b["status"] as? String ?? ""
                let tone = status == "paused" ? 2 : status == "slowed" ? 1 : 0
                let folder = b["folder"] as? String ?? ""
                let extra = project ? pad(projectLabel(folder), 18) + Style.dim(b["cmd"] as? String ?? "") : ""
                print("  " + (project ? "● " : "  ") + name + cpu + watts + pcore
                      + (status.isEmpty ? pad("", 11) : Style.tone(tone, pad(status, 11))) + extra)
            }
        }

        let held = (s["held"] as? [[String: Any]]) ?? []
        func label(_ h: [String: Any]) -> String {
            let f = h["folder"] as? String ?? ""
            return (h["name"] as? String ?? "?") + (f.isEmpty ? "" : " (\(projectLabel(f)))")
                + (h["manual"] as? Bool == true ? " [by you]" : "")
        }
        let frozen = held.filter { $0["frozen"] as? Bool == true }.map(label)
        let eased = held.filter { $0["frozen"] as? Bool != true && $0["eased"] as? Bool == true }.map(label)
        if running {
            print()
            if frozen.isEmpty && eased.isEmpty { print("  Nothing is slowed or paused.") }
            if !frozen.isEmpty { print("  " + Style.tone(2, "Paused until it cools: ") + frozen.joined(separator: ", ")) }
            if !eased.isEmpty { print("  " + Style.tone(1, "Slowed to the low-power cores: ") + eased.joined(separator: ", ")) }
            if let until = s["snoozedUntil"] as? Double, until > now {
                print("  Snoozed until \(clockTime(Date(timeIntervalSince1970: until))); end early with `heat snooze off`.")
            }
        }
    }

    static func sensors() {
        let p = ThermalPressure.level()
        print("macOS thermal pressure: \(p) (\(ThermalPressure.name(p)))   scale: 0 nominal, 1 moderate, 2 heavy, 3 trapping, 4 sleeping\n")
        print("Temperature sensors (°C):  tdie = chip, tdev = parts near the chip, NAND = SSD, gas gauge = battery")
        for t in HIDSensors.read().sorted(by: { $0.name < $1.name }) {
            print("  " + pad(t.name, 22) + String(format: "%6.1f", t.celsius))
        }
        print("\nBattery controller:")
        for k in ["Temperature", "VirtualTemperature"] {
            if let c = BatteryPack.celsius(k) { print("  " + pad(k, 22) + String(format: "%6.1f °C", c)) }
        }
        for k in ["CurrentCapacity", "ExternalConnected", "IsCharging", "CycleCount", "DesignCapacity", "NominalChargeCapacity"] {
            if let v = BatteryPack.value(k) { print("  " + pad(k, 22) + "\(v)") }
        }
        if let life = (BatteryPack.value("BatteryData") as? [String: Any])?["LifetimeData"] as? [String: Any],
           let hi = life["MaximumTemperature"], let lo = life["MinimumTemperature"] {
            print("  " + pad("Lifetime range", 22) + "\(lo) to \(hi) °C")
        }
    }
}

extension Report {
    static func show(hours: Double) {
        let cfg = Config.load()
        let lines = Report.lines(rows: LogFile.rows(since: Date().timeIntervalSince1970 - hours * 3600), hours: hours, cfg: cfg)
        for (i, line) in lines.enumerated() { print(i == 0 && lines.count > 1 ? Style.bold(line) : line) }
    }
}
