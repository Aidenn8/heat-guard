import Foundation

/// Where the battery temperature is heading, from the guard's recent readings.
enum Trend {
    /// Least-squares slope in °C per 10 minutes. Nil with fewer than 5 readings or under 3 minutes covered,
    /// where one noisy reading would swing it.
    static func slope(_ pts: [(t: Double, c: Double)]) -> Double? {
        guard pts.count >= 5, let first = pts.map(\.t).min(), let last = pts.map(\.t).max(), last - first >= 180 else {
            return nil
        }
        let n = Double(pts.count)
        let meanT = pts.reduce(0) { $0 + ($1.t - first) } / n
        let meanC = pts.reduce(0) { $0 + $1.c } / n
        var sxy = 0.0, sxx = 0.0
        for p in pts {
            let dt = p.t - first - meanT
            sxy += dt * (p.c - meanC)
            sxx += dt * dt
        }
        guard sxx > 0 else { return nil }
        let perTenMinutes = sxy / sxx * 600
        return perTenMinutes.isFinite ? perTenMinutes : nil
    }

    /// Minutes until `current` reaches `limit` at `slope` °C per 10 minutes. Nil when it isn't rising
    /// or is already there.
    static func eta(current: Double, slope: Double, limit: Double) -> Double? {
        guard slope > 0, current < limit else { return nil }
        let minutes = (limit - current) / slope * 10
        return minutes.isFinite ? minutes : nil
    }

    /// The early warning, in plain words, when the battery is within 2 °C of `calm`, rising at least
    /// 0.5 °C per 10 minutes, and due to reach `ease` (where project jobs get slowed) within 15 minutes.
    static func warning(battery: Double, slope: Double?, calm: Double, ease: Double) -> String? {
        guard let slope, slope >= 0.5, battery >= calm - 2,
              let minutes = eta(current: battery, slope: slope, limit: ease), minutes <= 15 else { return nil }
        return String(format: "battery warming %.1f °C per 10 min (now %.1f °C); at this rate it reaches %g °C, "
                      + "where the guard slows project jobs, in about %.0f min", slope, battery, ease, max(1, minutes))
    }
}
