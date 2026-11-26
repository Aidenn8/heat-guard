import Foundation

/// Whole-Mac power and battery facts. Any field is nil when the Mac doesn't report it.
struct PowerReading {
    /// What the whole Mac is drawing right now, in watts (from the adapter or the battery).
    var systemW: Double?
    /// The power adapter's rating, when one is plugged in.
    var adapterW: Int?
    var onAC: Bool?
    var charging: Bool?
    /// Charge in percent.
    var charge: Int?
    /// How much of its original capacity the battery still holds, in percent.
    var health: Int?
    var cycles: Int?
    /// Power flowing out of (or, when charging, into) the battery, in watts, as the SMC reports it.
    var batteryW: Double?
    /// Power coming in from the adapter, in watts.
    var inW: Double?
}

enum Power {
    static func read() -> PowerReading {
        var p = PowerReading()
        p.systemW = systemW(smc: SMC.float("PSTR"), telemetry: nil) ?? telemetryW()   // the slow figure only if needed
        p.batteryW = watts(SMC.float("PPBR").map(Double.init))
        p.inW = watts(SMC.float("PDTR").map(Double.init))
        p.onAC = BatteryPack.bool("ExternalConnected")
        if p.onAC == true, let a = BatteryPack.value("AdapterDetails") as? [String: Any],
           let w = (a["Watts"] as? NSNumber)?.intValue, w > 0 {
            p.adapterW = w
        }
        p.charging = BatteryPack.bool("IsCharging")
        p.charge = BatteryPack.int("CurrentCapacity")
        if let nominal = BatteryPack.int("NominalChargeCapacity"), let design = BatteryPack.int("DesignCapacity"),
           nominal > 0, design > 0 {
            p.health = Int((Double(nominal) / Double(design) * 100).rounded())
        }
        p.cycles = BatteryPack.int("CycleCount")
        return p
    }

    /// The whole Mac's draw: the SMC's real-time figure when it gives a sane one, else the battery
    /// controller's `SystemLoad` (which changes only about once a minute).
    static func systemW(smc: Float?, telemetry: Double?) -> Double? {
        if let w = smc, w.isFinite, w > 0, w < 1000 { return Double(w) }
        return telemetry
    }

    /// A watts figure that is a real number of sane size (it may be negative: a battery being charged).
    static func watts(_ w: Double?) -> Double? {
        guard let w, w.isFinite, abs(w) < 1000 else { return nil }
        return w
    }

    /// `PowerTelemetryData.SystemLoad`, in watts.
    private static func telemetryW() -> Double? {
        guard let t = BatteryPack.value("PowerTelemetryData") as? [String: Any],
              let mw = (t["SystemLoad"] as? NSNumber)?.doubleValue, mw.isFinite, mw >= 0, mw < 1_000_000 else { return nil }
        return mw / 1000   // milliwatts
    }
}
