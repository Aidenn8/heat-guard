import Foundation

/// One line of log.csv: one check by the guard. Missing values (a sensor that didn't answer, or a
/// column an older version didn't write) are nil.
struct LogRow {
    var t: Double
    var level: Int
    var pressure: Int
    var chip: Double? = nil
    var ssd: Double? = nil
    var battery: Double? = nil
    var batteryVirtual: Double? = nil
    var onAC: Bool? = nil
    var charge: Int? = nil
    /// Processes slowed (not paused) at this check, and processes paused.
    var eased = 0
    var paused = 0
    /// The process drawing the most power at this check (the most CPU in older files).
    var top = ""
    var topCPU: Double? = nil
    /// Whole-Mac power in watts.
    var systemW: Double? = nil
    var topW: Double? = nil
    var topPcore: Double? = nil
    /// Battery trend in °C per 10 minutes.
    var trend: Double? = nil
}

/// The guard's history: log.csv (one line per check) and log.1.csv (the file before the last rotation).
/// New columns are only ever added at the end, and readers find columns by their header name, so files
/// written by older versions keep working (and older readers, which use fixed positions, still work on new files).
enum LogFile {
    static let columns = ["time", "level", "pressure", "chip_c", "ssd_c", "battery_c", "battery_virtual_c", "on_ac",
                          "charge_pct", "eased", "paused", "top_process", "top_cpu_pct",
                          "system_w", "top_w", "top_pcore_pct", "trend_c_per_10min"]
    static let header = columns.joined(separator: ",")
    static let rotateBytes = 10_000_000

    /// Rows at or after `since` (seconds since 1970) from both files, oldest first.
    static func rows(since: Double) -> [LogRow] {
        var out: [LogRow] = []
        for path in [Paths.oldLog, Paths.log] {
            guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { continue }
            out += parse(text, since: since)
        }
        return out.sorted { $0.t < $1.t }
    }

    /// A header line: it names a "time" column and doesn't start with a number.
    static func isHeader<S: StringProtocol>(_ line: S) -> Bool {
        let f = line.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        return f.contains("time") && Double(f.first ?? "") == nil
    }

    /// Rows from CSV text. A header line sets the columns for the lines after it (until the next header).
    static func parse(_ text: String, since: Double) -> [LogRow] {
        var col = Dictionary(uniqueKeysWithValues: columns.enumerated().map { ($1, $0) })
        var out: [LogRow] = []
        for line in text.split(separator: "\n") {
            let f = line.split(separator: ",", omittingEmptySubsequences: false)
            if Double(f.first?.trimmingCharacters(in: .whitespaces) ?? "") == nil {
                if isHeader(line) {
                    col = [:]
                    for (i, name) in f.enumerated() { col[name.trimmingCharacters(in: .whitespaces)] = i }
                }
                continue
            }
            func field(_ name: String) -> Substring? {
                guard let i = col[name], i < f.count else { return nil }
                let v = f[i].trimmingCharacters(in: .whitespaces)
                return v.isEmpty ? nil : Substring(v)
            }
            func num(_ name: String) -> Double? { field(name).flatMap { Double($0) }.flatMap { $0.isFinite ? $0 : nil } }
            func int(_ name: String) -> Int? { num(name).map { clampInt($0.rounded(), -1_000_000_000, 1_000_000_000) } }
            guard let t = num("time"), t >= since else { continue }
            var r = LogRow(t: t, level: int("level") ?? 0, pressure: int("pressure") ?? -1)
            r.chip = num("chip_c")
            r.ssd = num("ssd_c")
            r.battery = num("battery_c")
            r.batteryVirtual = num("battery_virtual_c")
            r.onAC = field("on_ac").map { $0 == "1" }
            r.charge = int("charge_pct")
            r.eased = int("eased") ?? 0
            r.paused = int("paused") ?? 0
            r.top = field("top_process").map(String.init) ?? ""
            r.topCPU = num("top_cpu_pct")
            r.systemW = num("system_w")
            r.topW = num("top_w")
            r.topPcore = num("top_pcore_pct")
            r.trend = num("trend_c_per_10min")
            out.append(r)
        }
        return out
    }

    /// The CSV line for one row (no newline). Commas in the process name become spaces.
    static func line(_ r: LogRow) -> String {
        func f(_ d: Double?, _ places: Int) -> String {
            guard let d, d.isFinite else { return "" }
            return String(format: "%.\(places)f", d)
        }
        let name = r.top.map { $0 == "," || $0 == "\n" || $0 == "\r" ? " " : $0 }
        let fields: [String] = [
            String(clampInt(r.t, 0, Int.max / 2)), String(r.level), String(r.pressure),
            f(r.chip, 1), f(r.ssd, 1), f(r.battery, 1), f(r.batteryVirtual, 1),
            r.onAC.map { $0 ? "1" : "0" } ?? "", r.charge.map(String.init) ?? "",
            String(r.eased), String(r.paused), String(name), f(r.topCPU, 0),
            f(r.systemW, 1), f(r.topW, 2), f(r.topPcore, 0), f(r.trend, 2),
        ]
        return fields.joined(separator: ",")
    }

    /// Append one row to log.csv, moving a full log.csv to log.1.csv first.
    static func append(_ r: LogRow) {
        if let size = (try? FileManager.default.attributesOfItem(atPath: Paths.log))?[.size] as? Int, size > rotateBytes {
            unlink(Paths.oldLog)
            rename(Paths.log, Paths.oldLog)
        }
        if !FileManager.default.fileExists(atPath: Paths.log) { appendLine(header + "\n", to: Paths.log) }
        appendLine(line(r) + "\n", to: Paths.log)
    }

    /// Make sure log.csv starts with the current header. A file from an older version gets the new header
    /// in place of its old one; its rows stay as they are (they simply lack the newer columns at the end).
    static func prepare() {
        guard let data = FileManager.default.contents(atPath: Paths.log), !data.isEmpty else { return }
        let newline = data.firstIndex(of: UInt8(ascii: "\n")) ?? data.endIndex
        let first = String(decoding: data[data.startIndex..<newline], as: UTF8.self)
        guard first != header else { return }
        var fixed = Data((header + "\n").utf8)
        if isHeader(first) {
            if newline < data.endIndex { fixed.append(data[data.index(after: newline)...]) }
        } else {
            fixed.append(data)   // no header at all: keep every line
        }
        try? fixed.write(to: URL(fileURLWithPath: Paths.log), options: .atomic)
    }
}
