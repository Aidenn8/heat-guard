import Foundation

/// The guard's level rule: what one check's readings call for, and the level that follows. Pure, so it
/// can be tested; the daemon keeps the streaks and the clock.
///   0 OK     nothing touched
///   1 EASE   busy project processes moved to the efficiency cores
///   2 PAUSE  busy project processes frozen until the Mac cools
enum LevelRule {
    struct Call {
        /// The level the readings call for.
        var want = 0
        /// Why, in plain words (empty when nothing calls for action).
        var why: [String] = []
        /// The lowest level to step down to while it is still this warm.
        var stay = 0
        /// macOS reported hard throttling for long enough to pause, but nothing measured here is hot, so
        /// it was not acted on.
        var unconfirmedPressure = false
        /// macOS's hard throttling, backed by heat, calls for the pause.
        var pressurePauses = false
    }

    /// `pressureStreak`: counted checks in a row, this one included, with pressure at `pressurePause` or
    /// more. `chipStreak`: the same with the chip at `chipEase` or more. `heldOnPressure`: the guard is in a
    /// pause that backed-up pressure started (see `holdsOnPressure`); while macOS keeps reporting the
    /// pressure, that counts as backed, though the paused jobs have let the chip cool.
    static func call(battery: Double?, chip: Double?, pressure: Int, pressureStreak: Int, chipStreak: Int,
                     heldOnPressure: Bool = false, cfg: Config) -> Call {
        var c = Call()
        if let b = battery, b >= cfg.batteryPause {
            c.want = 2
            c.why.append(String(format: "battery %.1f °C", b))
        } else if let b = battery, b >= cfg.batteryEase {
            c.want = 1
            c.why.append(String(format: "battery %.1f °C", b))
        }
        // One reading of hard throttling is routine; two in a row, or one a step past the limit, is not,
        // provided the chip or the battery is hot enough to back it up.
        let confirmed = heldOnPressure || pressureConfirmed(pressure: pressure, battery: battery, chip: chip, cfg: cfg)
        if pressureStreak >= 2 || pressure >= min(4, cfg.pressurePause + 1) {
            if confirmed {
                c.want = 2
                c.pressurePauses = true
                c.why.append("macOS throttling hard (\(ThermalPressure.name(pressure)))")
            } else {
                c.unconfirmedPressure = true
            }
        }
        if chipStreak >= 3, let chip {
            c.want = max(c.want, 1)
            c.why.append(String(format: "chip %.0f °C for %@ s", chip, String(format: "%g", 3 * cfg.intervalSeconds)))
        }
        if (battery ?? 0) >= cfg.batteryCalm || (chip ?? 0) >= cfg.chipCalm { c.stay = 1 }
        if (battery ?? 0) >= cfg.batteryPause - 2 || (pressure >= cfg.pressurePause && confirmed) { c.stay = 2 }
        return c
    }

    /// Whether macOS's report of hard throttling is backed by heat here: the chip at `pressureChipMin` or
    /// more, or the battery at `batteryCalm` or more. "Sleeping" (4) needs no backing, and neither does a
    /// report when no temperature could be read at all (nothing says it is cool).
    static func pressureConfirmed(pressure: Int, battery: Double?, chip: Double?, cfg: Config) -> Bool {
        if pressure >= 4 || (battery == nil && chip == nil) { return true }
        return (chip.map { $0 >= cfg.pressureChipMin } ?? false) || (battery.map { $0 >= cfg.batteryCalm } ?? false)
    }

    /// The level after this check: up at once; down only once `3 × interval` (less a second) has passed at
    /// this level, and only as far as `stay` allows; never down on an unknown reading (unknown is not
    /// cool); 0 while snoozed.
    static func next(level: Int, want: Int, stay: Int, heldFor: Double, interval: Double, unknown: Bool, snoozed: Bool) -> Int {
        if snoozed { return 0 }
        if want > level { return want }
        if want < level, heldFor >= 3 * interval - 1 { return max(want, min(level, unknown ? level : stay)) }
        return level
    }

    /// Whether the pause after this check is one that backed-up pressure started (or keeps): it holds while
    /// the pressure lasts, so the jobs aren't let go every minute just because pausing them cooled the chip
    /// (about 60 s paused, 20 s running, over and over). Over once the level drops below 2.
    static func holdsOnPressure(next: Int, call: Call, before: Bool) -> Bool {
        next >= 2 && (before || call.pressurePauses)
    }

    /// Whether to log `unconfirmedNote` now (the daemon also limits it to once per 30 min): only when it is
    /// true that nothing was paused because of it: not while a pause is held, and not while snoozed.
    static func notesUnconfirmed(_ call: Call, next: Int, snoozed: Bool) -> Bool {
        call.unconfirmedPressure && next < 2 && !snoozed
    }

    /// The event logged (at most every 30 min) when macOS's report alone would have paused jobs.
    static func unconfirmedNote(chip: Double?, battery: Double?) -> String {
        let parts = [chip.map { String(format: "chip %.0f °C", $0) }, battery.map { String(format: "battery %.1f °C", $0) }]
        return "warning: macOS reports heavy throttling, but nothing here is hot (\(parts.compactMap { $0 }.joined(separator: ", "))), "
            + "so nothing was paused"
    }
}
