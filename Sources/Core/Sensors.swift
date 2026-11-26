import Foundation
import IOKit

/// Chip, SSD and battery temperatures from the IOHID event system: the private interface
/// that menu-bar temperature apps use on Apple Silicon. No admin rights needed.
enum HIDSensors {
    private typealias CreateFn = @convention(c) (CFAllocator?) -> Unmanaged<AnyObject>?
    private typealias SetMatchingFn = @convention(c) (AnyObject, CFDictionary) -> Int32
    private typealias CopyServicesFn = @convention(c) (AnyObject) -> Unmanaged<CFArray>?
    private typealias CopyPropertyFn = @convention(c) (AnyObject, CFString) -> Unmanaged<AnyObject>?
    private typealias CopyEventFn = @convention(c) (AnyObject, Int64, Int32, Int64) -> Unmanaged<AnyObject>?
    private typealias GetFloatFn = @convention(c) (AnyObject, Int32) -> Double

    private static let lib = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW)
    private static func fn<T>(_ name: String, _: T.Type) -> T? {
        guard let lib, let p = dlsym(lib, name) else { return nil }
        return unsafeBitCast(p, to: T.self)
    }
    private static let copyServices = fn("IOHIDEventSystemClientCopyServices", CopyServicesFn.self)
    private static let copyProperty = fn("IOHIDServiceClientCopyProperty", CopyPropertyFn.self)
    private static let copyEvent = fn("IOHIDServiceClientCopyEvent", CopyEventFn.self)
    private static let getFloat = fn("IOHIDEventGetFloatValue", GetFloatFn.self)
    private static let client: AnyObject? = {
        guard let create = fn("IOHIDEventSystemClientCreate", CreateFn.self),
              let setMatching = fn("IOHIDEventSystemClientSetMatching", SetMatchingFn.self),
              let c = create(kCFAllocatorDefault)?.takeRetainedValue() else { return nil }
        // Usage page 0xff00 / usage 5 selects Apple's temperature sensors.
        _ = setMatching(c, ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5] as CFDictionary)
        return c
    }()

    private static let lock = NSLock()
    private static var named: [(name: String, service: AnyObject)] = []
    private static var relister = Relister()
    private static let relistLock = NSLock()

    /// The sensors and their names, listed once (they don't change while the Mac runs, and naming
    /// them costs more than reading them); listed again while the list is still empty.
    private static func services() -> [(name: String, service: AnyObject)] {
        lock.lock()
        defer { lock.unlock() }
        if named.isEmpty, let client, let copyServices, let copyProperty,
           let list = copyServices(client)?.takeRetainedValue() as? [AnyObject] {
            named = list.compactMap { s in
                (copyProperty(s, "Product" as CFString)?.takeRetainedValue() as? String).map { ($0, s) }
            }
        }
        return named
    }

    /// Every sensor, or only those whose name passes `include` (each reading costs about a millisecond).
    /// If the cached sensors give no reading at all, they are listed again (at most once a minute).
    static func read(_ include: (String) -> Bool = { _ in true }) -> [(name: String, celsius: Double)] {
        guard let copyEvent, let getFloat else { return [] }
        let temperatureEvent: Int64 = 15
        let temperatureField = Int32(15 << 16)
        func attempt() -> [(name: String, celsius: Double)] {
            var out: [(name: String, celsius: Double)] = []
            for (name, s) in services() where include(name) {
                guard let event = copyEvent(s, temperatureEvent, 0, 0)?.takeRetainedValue() else { continue }
                let t = getFloat(event, temperatureField)
                if t > 0, t < 150 { out.append((name, t)) }   // unused channels read about -1
            }
            return out
        }
        relistLock.lock()
        defer { relistLock.unlock() }
        return relister.read(now: Double(Procs.monotonicNs()) / 1e9, attempt, relist: {
            lock.lock()
            named = []
            lock.unlock()
        })
    }
}

/// Retry policy for a cached list that has gone stale: when a read comes back empty, drop the cache
/// and read once more, but no more than once per `minGap` seconds (on a Mac without such sensors,
/// listing them on every read would waste time for nothing).
struct Relister {
    let minGap: Double
    private(set) var last = -Double.infinity

    init(minGap: Double = 60) { self.minGap = minGap }

    mutating func read<T>(now: Double, _ attempt: () -> [T], relist: () -> Void) -> [T] {
        let out = attempt()
        guard out.isEmpty, now - last >= minGap else { return out }
        last = now
        relist()
        return attempt()
    }
}

/// The battery's own controller (AppleSmartBattery in the I/O registry).
enum BatteryPack {
    private static let service: io_service_t =
        IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSmartBattery"))

    /// This Mac has a battery (a desktop Mac has none).
    static var present: Bool { service != 0 }

    static func value(_ key: String) -> Any? {
        guard service != 0 else { return nil }
        return IORegistryEntryCreateCFProperty(service, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    }
    static func int(_ key: String) -> Int? { (value(key) as? NSNumber)?.intValue }
    static func bool(_ key: String) -> Bool? { (value(key) as? NSNumber)?.boolValue }
    static func celsius(_ key: String) -> Double? {
        guard let v = int(key), v > 0, v < 10_000 else { return nil }   // hundredths of a degree
        return Double(v) / 100
    }
}

/// macOS's own verdict on how hard it is working to stay cool (notify key from OSThermalNotification.h).
enum ThermalPressure {
    static let names = ["nominal", "moderate", "heavy", "trapping", "sleeping"]
    private typealias RegisterFn = @convention(c) (UnsafePointer<CChar>, UnsafeMutablePointer<Int32>) -> UInt32
    private typealias GetStateFn = @convention(c) (Int32, UnsafeMutablePointer<UInt64>) -> UInt32
    private static let lib = dlopen(nil, RTLD_NOW)
    private static let getState: GetStateFn? =
        dlsym(lib, "notify_get_state").map { unsafeBitCast($0, to: GetStateFn.self) }
    private static let token: Int32? = {
        guard let p = dlsym(lib, "notify_register_check") else { return nil }
        let register = unsafeBitCast(p, to: RegisterFn.self)
        var t: Int32 = 0
        return register("com.apple.system.thermalpressurelevel", &t) == 0 ? t : nil
    }()

    static func level() -> Int {
        guard let token, let getState else { return -1 }
        var s: UInt64 = 0
        return getState(token, &s) == 0 ? Int(s) : -1
    }
    static func name(_ level: Int) -> String { names.indices.contains(level) ? names[level] : "unknown" }
}

struct Reading {
    var pressure = -1
    var chip: Double?            // hottest die sensor
    var ssd: Double?
    var battery: Double?         // battery cell temperature (what the battery logs as its own)
    var batteryVirtual: Double?  // Apple's "VirtualTemperature": runs ~8 °C warmer; logged, not acted on
    var onAC: Bool?
    var charge: Int?
    var charging: Bool?

    static func sample() -> Reading {
        var r = Reading()
        r.pressure = ThermalPressure.level()
        let temps = HIDSensors.read { $0.contains("tdie") || $0.hasPrefix("NAND") }
        r.chip = temps.filter { $0.name.contains("tdie") }.map(\.celsius).max()
        r.ssd = temps.filter { $0.name.hasPrefix("NAND") }.map(\.celsius).max()
        r.battery = BatteryPack.celsius("Temperature")
        r.batteryVirtual = BatteryPack.celsius("VirtualTemperature")
        r.onAC = BatteryPack.bool("ExternalConnected")
        r.charge = BatteryPack.int("CurrentCapacity")
        r.charging = BatteryPack.bool("IsCharging")
        return r
    }

    var dict: [String: Any] {
        ["pressure": pressure, "chip": chip.map(round1) ?? NSNull(), "ssd": ssd.map(round1) ?? NSNull(),
         "battery": battery.map(round1) ?? NSNull(), "batteryVirtual": batteryVirtual.map(round1) ?? NSNull(),
         "onAC": onAC ?? NSNull(), "charge": charge ?? NSNull(), "charging": charging ?? NSNull()]
    }
}

func round1(_ x: Double) -> Double { (x * 10).rounded() / 10 }
