import Foundation

/// Plain POSIX write, so a closed or broken stderr can never raise an exception.
func eprint(_ s: String) { writeAll(STDERR_FILENO, s + "\n") }

func readJSON(_ path: String) -> Any? {
    FileManager.default.contents(atPath: path).flatMap { try? JSONSerialization.jsonObject(with: $0) }
}

/// Write atomically (the file is replaced whole or not at all). False when nothing was written.
@discardableResult
func writeJSON(_ o: Any, _ path: String) -> Bool {
    guard JSONSerialization.isValidJSONObject(o),
          let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return false }
    return (try? d.write(to: URL(fileURLWithPath: path), options: .atomic)) != nil
}

/// Move a file that couldn't be read out of the way, keeping it for a person to look at: it becomes
/// `<path>.unreadable-<unix seconds>` ("-2", "-3", … added if that name is taken), never replacing a file
/// set aside before. Returns the new path; nil if there was nothing to move or it couldn't be moved.
@discardableResult
func setAside(_ path: String, now: Date = Date()) -> String? {
    let base = path + ".unreadable-\(Int(now.timeIntervalSince1970))"
    for n in 1...100 {
        let to = n == 1 ? base : base + "-\(n)"
        if renamex_np(path, to, UInt32(RENAME_EXCL)) == 0 { return to }
        if errno == ENOTSUP || errno == EINVAL {   // a volume without exclusive rename: a link never replaces either
            if link(path, to) == 0 { unlink(path); return to }
        }
        if errno != EEXIST { return nil }
    }
    return nil
}

/// Write all of `s`, retrying short writes; gives up quietly on an error.
func writeAll(_ fd: Int32, _ s: String) {
    let bytes = Array(s.utf8)
    var off = 0
    while off < bytes.count {
        let n = bytes[off...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { break }
        off += n
    }
}

/// Append with plain POSIX calls so a missing folder or full disk is a silent no-op, never an exception.
func appendLine(_ line: String, to path: String) {
    let fd = open(path, O_WRONLY | O_APPEND | O_CREAT, 0o644)
    guard fd >= 0 else { return }
    defer { close(fd) }
    writeAll(fd, line)
}

/// Clamp into lo...hi, keeping fractions; NaN gives lo.
func clampDouble(_ v: Double, _ lo: Double, _ hi: Double) -> Double {
    v.isNaN ? lo : min(hi, max(lo, v))
}

/// Convert to Int and clamp into lo...hi without trapping on huge, infinite or NaN values (NaN gives lo).
func clampInt(_ v: Double, _ lo: Int, _ hi: Int) -> Int {
    if v.isNaN || v <= Double(lo) { return lo }
    if v >= Double(hi) { return hi }
    return Int(v)
}

/// The events.log time format, in a fixed locale so it reads back the same whatever the Mac's settings.
let eventTimeFormat: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd HH:mm:ss"
    return f
}()

func timestamp(_ d: Date = Date()) -> String { eventTimeFormat.string(from: d) }

/// "14:05": a clock time in 24-hour form, in a fixed locale so the Mac's region settings can't change it.
let clockFormat: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "HH:mm"
    return f
}()

func clockTime(_ d: Date) -> String { clockFormat.string(from: d) }

/// The string padded with spaces to `n` characters (left as it is when longer).
func pad(_ s: String, _ n: Int) -> String { s.count >= n ? s : s + String(repeating: " ", count: n - s.count) }

/// A span of minutes in words: "under a minute", "14 min", "2 h 5 min".
func duration(_ minutes: Double) -> String {
    if minutes < 1 { return minutes > 0 ? "under a minute" : "0 min" }
    if minutes < 60 { return "\(Int(minutes.rounded())) min" }
    return "\(Int(minutes) / 60) h \(Int(minutes) % 60) min"
}

/// `heat snooze`: the guard keeps logging but releases everything and takes no action until then.
enum Snooze {
    /// The longest snooze: a day.
    static let maxMinutes = 1440.0

    /// When the snooze ends; the distant past when there is none. Never more than a day after the file
    /// was written, even if an older version wrote a bigger value.
    static func until() -> Date {
        guard let s = try? String(contentsOfFile: Paths.snooze, encoding: .utf8),
              let t = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)), t.isFinite else { return .distantPast }
        var end = t
        if let written = (try? FileManager.default.attributesOfItem(atPath: Paths.snooze))?[.modificationDate] as? Date {
            end = min(end, written.timeIntervalSince1970 + maxMinutes * 60)
        }
        return Date(timeIntervalSince1970: end)
    }

    /// Minutes for `heat snooze ARG`: 30 without an argument, 0 for "off" or "0", capped at a day.
    /// Nil for anything else (negative, not a number, infinite), so nothing is written.
    static func minutes(_ arg: String?) -> Double? {
        guard let arg else { return 30 }
        let a = arg.trimmingCharacters(in: .whitespaces).lowercased()
        if a == "off" || a == "0" { return 0 }
        guard let m = Double(a), m.isFinite, m > 0 else { return nil }
        return min(m, maxMinutes)
    }

    /// Snooze for `minutes` from now (capped at a day); 0 or less ends the snooze.
    static func set(minutes: Double) {
        Paths.ensure()
        guard minutes.isFinite, minutes > 0 else { unlink(Paths.snooze); return }
        let end = Date().timeIntervalSince1970 + min(minutes, maxMinutes) * 60
        try? String(end).write(toFile: Paths.snooze, atomically: true, encoding: .utf8)
    }
}

/// Short name for a project folder: the folder itself, ignoring worktree checkouts kept in a hidden
/// folder (".../p/.something/worktrees/name/..." is labelled "p").
func projectLabel(_ folder: String) -> String {
    let parts = folder.split(separator: "/", omittingEmptySubsequences: false)
    var keep = parts.count
    for i in parts.indices where i + 2 < parts.count {
        if parts[i].count > 1, parts[i].hasPrefix("."), parts[i + 1] == "worktrees", !parts[i + 2].isEmpty { keep = i; break }
    }
    return (parts.prefix(keep).joined(separator: "/") as NSString).lastPathComponent
}

/// The command line, shortened for display: program name plus its arguments.
func shortCommand(args: [String], max: Int = 70) -> String {
    var a = args
    guard !a.isEmpty else { return "" }
    a[0] = (a[0] as NSString).lastPathComponent
    let s = a.joined(separator: " ")
    return s.count > max ? String(s.prefix(max - 3)) + "..." : s
}
