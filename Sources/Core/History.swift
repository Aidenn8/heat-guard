import Foundation

/// The guard's past checks and events, shaped for the app's HISTORY view.
enum History {
    static let maxRows = 720
    /// The most events one answer carries (the newest are kept).
    static let maxEvents = 2000

    /// The checks of the last `hours` (from log.csv and log.1.csv), oldest first, merged into at most
    /// `maxRows` rows that each cover an equal slice of time. Temperatures, level, pressure, eased and
    /// paused keep the slice's highest value, so a short spike or a brief pause is never averaged away;
    /// whole-Mac and top-process watts keep the slice's mean. A slice without checks (the Mac was asleep
    /// or the guard was off) gives no row. Keys: t, level, pressure, chip, battery, systemW, topName,
    /// topW, eased, paused; a missing reading is null.
    static func load(hours: Double, maxRows: Int = 720, now: Double = Date().timeIntervalSince1970) -> [[String: Any]] {
        let span = clampDouble(hours, 1.0 / 60, 24 * 366) * 3600
        let from = now - span
        return bucket(LogFile.rows(since: from).filter { $0.t <= now }, from: from, span: span, maxRows: maxRows)
    }

    /// `rows` merged into at most `maxRows` equal slices of [from, from + span].
    static func bucket(_ rows: [LogRow], from: Double, span: Double, maxRows: Int) -> [[String: Any]] {
        let n = max(1, maxRows)
        let width = max(span, 1) / Double(n)
        var slices: [Int: [LogRow]] = [:]
        for r in rows where r.t.isFinite {
            let i = Int(clampDouble(((r.t - from) / width).rounded(.down), 0, Double(n - 1)))
            slices[i, default: []].append(r)
        }
        return slices.keys.sorted().compactMap { slices[$0].map(merge) }
    }

    private static func merge(_ rows: [LogRow]) -> [String: Any] {
        func maxOf(_ v: [Double?]) -> Double? { v.compactMap { $0 }.max() }
        func meanOf(_ v: [Double?]) -> Double? {
            let x = v.compactMap { $0 }
            return x.isEmpty ? nil : x.reduce(0, +) / Double(x.count)
        }
        // The busiest process of the slice: the one with the most watts summed over its checks (older
        // rows without watts count each check once).
        var weight: [String: Double] = [:]
        for r in rows where !r.top.isEmpty { weight[r.top, default: 0] += r.topW ?? 1 }
        let top = weight.max { $0.value != $1.value ? $0.value < $1.value : $0.key > $1.key }?.key
        let t = rows.map(\.t).reduce(0, +) / Double(rows.count)
        return [
            "t": Snapshot.num(t, 0),
            "level": rows.map(\.level).max() ?? 0,
            "pressure": rows.map(\.pressure).max() ?? -1,
            "chip": Snapshot.num(maxOf(rows.map(\.chip)), 1),
            "battery": Snapshot.num(maxOf(rows.map(\.battery)), 1),
            "systemW": Snapshot.num(meanOf(rows.map(\.systemW)), 1),
            "topName": top ?? NSNull(),
            "topW": Snapshot.num(meanOf(rows.map(\.topW)), 2),
            "eased": rows.map(\.eased).max() ?? 0,
            "paused": rows.map(\.paused).max() ?? 0,
        ]
    }

    /// Events at or after `since` (seconds since 1970), oldest first, at most `limit` (the newest kept), from
    /// events.log and the events.1.log before it. Same fields as `Events.tail`; lines without a timestamp
    /// are left out.
    static func events(since: Double, limit: Int = maxEvents) -> [[String: Any]] {
        guard limit > 0 else { return [] }
        return Array(Events.all(since: since).suffix(limit))
    }
}
