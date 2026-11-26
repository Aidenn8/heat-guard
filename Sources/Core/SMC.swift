import Foundation
import IOKit

/// Apple's System Management Controller: the chip that measures power and temperatures. Read-only here,
/// and no admin rights needed. Its whole-Mac power figure ("PSTR") changes every second, where the
/// battery controller's figure changes about once a minute.
enum SMC {
    /// C's SMCKeyData_t, byte for byte (80 bytes): the kernel copies it in and out as is.
    struct Version {   // 6 bytes
        var major: UInt8 = 0, minor: UInt8 = 0, build: UInt8 = 0, reserved: UInt8 = 0
        var release: UInt16 = 0
    }
    struct PowerLimits {   // 16 bytes
        var version: UInt16 = 0, length: UInt16 = 0
        var cpu: UInt32 = 0, gpu: UInt32 = 0, mem: UInt32 = 0
    }
    struct KeyInfo {   // 12 bytes, as in C (Swift would otherwise start the next field right after `attr`)
        var dataSize: UInt32 = 0
        var dataType: UInt32 = 0
        var attr: UInt8 = 0
        var pad: (UInt8, UInt8, UInt8) = (0, 0, 0)
    }
    struct Param {
        var key: UInt32 = 0                                  // 0
        var vers = Version()                                 // 4..9
        var pad0: UInt16 = 0                                 // 10..11
        var pLimit = PowerLimits()                           // 12..27
        var keyInfo = KeyInfo()                              // 28..39
        var result: UInt8 = 0                                // 40
        var status: UInt8 = 0                                // 41
        var data8: UInt8 = 0                                 // 42
        var pad1: UInt8 = 0                                  // 43
        var data32: UInt32 = 0                               // 44
        var bytes: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                    UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                    UInt8, UInt8, UInt8, UInt8) =
            (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)   // 48..79
    }

    private static let readKeyInfo: UInt8 = 9
    private static let readBytes: UInt8 = 5
    private static let floatType = fourCC("flt ")!

    /// Four ASCII characters packed big end first ("PSTR" → 0x50535452); nil for anything else.
    static func fourCC(_ s: String) -> UInt32? {
        let b = Array(s.utf8)
        guard b.count == 4, b.allSatisfy({ $0 >= 0x20 && $0 < 0x7F }) else { return nil }
        return b.reduce(0) { $0 << 8 | UInt32($1) }
    }

    private static let lock = NSLock()
    private static var connection: io_connect_t = 0
    /// When opening failed last (monotonic seconds): tried again at most once a minute.
    private static var failedAt: Double?
    /// The type and size of each key read so far (they never change while the Mac runs).
    private static var infos: [UInt32: KeyInfo] = [:]

    /// The key's value when it is a 4-byte float ("flt "); nil for an unknown key, another type, or no SMC.
    static func float(_ key: String) -> Float? {
        guard let k = fourCC(key) else { return nil }
        lock.lock()
        defer { lock.unlock() }
        guard let conn = open() else { return nil }
        let info: KeyInfo
        if let known = infos[k] {
            info = known
        } else {
            var ask = Param()
            ask.key = k
            ask.data8 = readKeyInfo
            guard let got = call(conn, ask), got.result == 0 else { return nil }
            info = got.keyInfo
            infos[k] = info
        }
        guard info.dataType == floatType, info.dataSize == 4 else { return nil }
        var ask = Param()
        ask.key = k
        ask.keyInfo.dataSize = info.dataSize
        ask.data8 = readBytes
        guard let got = call(conn, ask), got.result == 0 else { return nil }
        return withUnsafeBytes(of: got.bytes) { $0.loadUnaligned(as: Float.self) }   // little-endian, like the Mac
    }

    /// The connection, opened on first use and kept open (callers hold `lock`).
    private static func open() -> io_connect_t? {
        if connection != 0 { return connection }
        let now = Double(Procs.monotonicNs()) / 1e9
        if let t = failedAt, now - t < 60 { return nil }
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"))
        guard service != 0 else { failedAt = now; return nil }
        defer { IOObjectRelease(service) }
        var conn: io_connect_t = 0
        guard IOServiceOpen(service, mach_task_self_, 0, &conn) == kIOReturnSuccess, conn != 0 else { failedAt = now; return nil }
        connection = conn
        return conn
    }

    private static func call(_ conn: io_connect_t, _ input: Param) -> Param? {
        var inp = input
        var out = Param()
        var size = MemoryLayout<Param>.stride
        let rc = IOConnectCallStructMethod(conn, 2, &inp, MemoryLayout<Param>.stride, &out, &size)
        if rc == MACH_SEND_INVALID_DEST || rc == kIOReturnNotOpen || rc == kIOReturnNoDevice {
            IOServiceClose(conn)   // the connection went away: open a new one next time
            connection = 0
        }
        return rc == kIOReturnSuccess ? out : nil
    }
}
