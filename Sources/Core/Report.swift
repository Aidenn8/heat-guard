import Foundation

/// `heat report`: what happened over a stretch of the log, in plain sentences. The counts of slowed and
/// paused jobs come from the log's eased and paused columns (what was really held), not from the level
/// (PAUSE with nothing to pause pauses nothing).
enum Report {
    /// Spells when a column (slowed or paused jobs) was above zero.
    struct Spells: Equatable {
        /// The most at once.
        var most = 0
        /// Separate spells.
        var times = 0
        var minutes = 0.0
    }

    /// The minutes each check stands for: the time until the next one, capped at three intervals so that
    /// sleep and gaps in the log don't count; the last one stands for one interval.
    static func durations(_ rows: [LogRow], interval: Double) -> [Double] {
        let cap = 3 * interval
        return rows.indices.map { i in i + 1 < rows.count ? max(0, min(rows[i + 1].t - rows[i].t, cap)) / 60 : interval / 60 }
    }

    static func spells(_ rows: [LogRow], _ minutes: [Double], _ count: (LogRow) -> Int) -> Spells {
        var s = Spells()
        var inSpell = false
        for (r, m) in zip(rows, minutes) {
            let n = count(r)
            if n > 0 {
                s.most = max(s.most, n)
                s.minutes += m
                if !inSpell { s.times += 1 }
            }
            inSpell = n > 0
        }
        return s
    }

    /// "paused 2 jobs, 3 times, 14 min" ("jobs" is the most at once); "paused 0 jobs" when none were.
    static func phrase(_ verb: String, _ s: Spells) -> String {
        guard s.most > 0 else { return "\(verb) 0 jobs" }
        let jobs = s.most == 1 ? "1 job" : "\(s.most) jobs"
        let times = s.times == 1 ? "once" : "\(s.times) times"
        return "\(verb) \(jobs), \(times), \(duration(s.minutes))"
    }

    /// The report, one line per entry; the first line is the title. Rows must be oldest first.
    static func lines(rows: [LogRow], hours: Double, cfg: Config) -> [String] {
        guard rows.count >= 2 else {
            return ["Not much history yet: the guard logs a line every \(Int(cfg.intervalSeconds)) s. Try again later."]
        }
        let dur = durations(rows, interval: cfg.intervalSeconds)
        func minutes(_ pred: (LogRow) -> Bool) -> Double { zip(rows, dur).reduce(0) { $0 + (pred($1.0) ? $1.1 : 0) } }
        let watched = dur.reduce(0, +) / 60
        let batts = rows.compactMap(\.battery), chips = rows.compactMap(\.chip)
        let peakBatt = batts.max() ?? 0, avgBatt = batts.isEmpty ? 0 : batts.reduce(0, +) / Double(batts.count)

        var out = [String(format: "Last %g h · guard watched for %.1f h (%d checks)", hours, watched, rows.count), ""]
        out.append("  " + pad("Battery", 9) + String(format: "peak %.1f °C, average %.1f °C; at %.0f °C or more for ",
                                                       peakBatt, avgBatt, cfg.batteryCalm)
                   + duration(minutes { ($0.battery ?? 0) >= cfg.batteryCalm }))
        out.append("  " + pad("Chip", 9) + String(format: "peak %.0f °C; at %.0f °C or more for ", chips.max() ?? 0, cfg.chipCalm)
                   + duration(minutes { ($0.chip ?? 0) >= cfg.chipCalm }))
        out.append("  " + pad("macOS", 9) + "throttled hard for " + duration(minutes { $0.pressure >= cfg.pressurePause }))

        // Power, from versions of the guard that log it.
        let system = rows.compactMap(\.systemW)
        let topDraw = rows.filter { $0.topW != nil && !$0.top.isEmpty }.max { ($0.topW ?? 0) < ($1.topW ?? 0) }
        if !system.isEmpty || topDraw != nil {
            var parts: [String] = []
            if let peak = system.max() {
                parts.append(String(format: "the Mac drew up to %.1f W (average %.1f W)", peak, system.reduce(0, +) / Double(system.count)))
            }
            if let t = topDraw, let w = t.topW { parts.append(String(format: "the most by one process: %@, %.2f W", t.top, w)) }
            out.append("  " + pad("Power", 9) + parts.joined(separator: "; "))
        }

        let slowed = spells(rows, dur) { $0.eased }, paused = spells(rows, dur) { $0.paused }
        out.append("  " + pad("Guard", 9) + phrase("slowed", slowed) + "; " + phrase("paused", paused))

        var tops: [String: Int] = [:]
        for r in rows where (r.topCPU ?? 0) >= cfg.minCPUPercent && !r.top.isEmpty { tops[r.top, default: 0] += 1 }
        let busiest = tops.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }.prefix(3)
            .map { "\($0.key) (\(Int((Double($0.value) / Double(rows.count) * 100).rounded()))% of checks)" }
        if !busiest.isEmpty { out.append("  " + pad("Busiest", 9) + busiest.joined(separator: ", ")) }
        out.append("")

        // How often the guard stepped in at all: separate spells at EASE or PAUSE.
        let steps = spells(rows, dur) { $0.level >= 1 ? 1 : 0 }.times
        if peakBatt < cfg.batteryCalm {
            out.append(String(format: "The battery stayed cool (peak %.1f °C), so heat caused no meaningful extra wear in this window.", peakBatt))
        } else if peakBatt < cfg.batteryEase {
            out.append(String(format: "The battery got warm (peak %.1f °C) but stayed under the %.0f °C slow-down limit.", peakBatt, cfg.batteryEase))
        } else {
            out.append(String(format: "The battery got hot (peak %.1f °C) and the guard stepped in %@.", peakBatt,
                              steps == 1 ? "once" : "\(steps) times"))
        }
        return out
    }
}
