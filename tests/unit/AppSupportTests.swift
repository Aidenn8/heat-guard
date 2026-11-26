import Foundation

// Core pieces the app relies on: history for the HISTORY view, and the sampling costs the app keeps down.

/// 10,000 checks over the last day become at most 720 rows; a short spike survives the bucketing.
func historyBucketsTo720() {
    let now = Date().timeIntervalSince1970
    var text = LogFile.header + "\n"
    var sumW = 0.0
    for i in 0..<10_000 {
        var r = LogRow(t: now - 86_000 + Double(i) * 8.6, level: i == 5_000 ? 2 : 0, pressure: 0)
        r.battery = i == 7_777 ? 44.4 : 30 + Double(i % 7) * 0.1
        r.chip = i == 1_234 ? 99.9 : 50 + Double(i % 11)
        r.systemW = 10 + Double(i % 5)
        sumW += r.systemW!
        r.top = i % 2 == 0 ? "python3" : "node"
        r.topW = i % 2 == 0 ? 3 : 1
        r.eased = i == 3_000 ? 2 : 0
        text += LogFile.line(r) + "\n"
    }
    try? text.write(toFile: Paths.log, atomically: true, encoding: .utf8)
    let rows = History.load(hours: 24)
    func d(_ o: [String: Any], _ k: String) -> Double? { (o[k] as? NSNumber)?.doubleValue }
    let ts = rows.compactMap { d($0, "t") }
    let meanW = rows.compactMap { d($0, "systemW") }.reduce(0, +) / Double(max(1, rows.count))
    let keys: Set<String> = ["t", "level", "pressure", "chip", "battery", "systemW", "topName", "topW", "eased", "paused"]
    check(rows.count <= 720 && rows.count >= 600 && ts.count == rows.count && ts == ts.sorted()
          && rows.compactMap { d($0, "battery") }.max() == 44.4 && rows.compactMap { d($0, "chip") }.max() == 99.9
          && rows.compactMap { d($0, "level") }.max() == 2 && rows.compactMap { d($0, "eased") }.max() == 2
          && abs(meanW - sumW / 10_000) < 0.1 && rows.allSatisfy { Set($0.keys) == keys }
          && rows.allSatisfy { $0["topName"] as? String == "python3" }
          && JSONSerialization.isValidJSONObject(["rows": rows]), "historyBucketsTo720")
    // A short window keeps every check (no merging), and nothing older than the window comes back.
    let hour = History.load(hours: 1)
    let inHour = (0..<10_000).filter { now - 86_000 + Double($0) * 8.6 >= now - 3_600 }.count
    check(abs(hour.count - inHour) <= 1 && hour.allSatisfy { (d($0, "t") ?? 0) >= now - 3_601 }, "historyShortWindowKeepsEveryCheck")
    unlink(Paths.log)
}

/// History.events gives the events from a time on, oldest first, from the whole events.log.
func historyEventsSince() {
    let base = Date(timeIntervalSince1970: 1_795_600_000)
    let lines = (0..<500).map { timestamp(base.addingTimeInterval(Double($0) * 60)) + " event \($0)\n" }.joined()
    try? lines.write(toFile: Paths.events, atomically: true, encoding: .utf8)
    let ev = History.events(since: base.timeIntervalSince1970 + 100 * 60)
    check(ev.count == 400 && ev.first?["text"] as? String == "event 100" && ev.last?["text"] as? String == "event 499"
          && (ev.first?["t"] as? Double) == base.timeIntervalSince1970 + 6_000, "historyEventsSince")
    unlink(Paths.events)
}

/// The app's sampler starts over after a long gap (the window was hidden) instead of reporting an
/// average over the whole gap; the guard's sampler (no gap limit) keeps its rates.
func samplerGapStartsOver() {
    let app = Sampler(), daemon = Sampler()
    app.maxGap = 1.0
    _ = app.sample(); _ = daemon.sample()
    usleep(1_300_000)
    let afterGap = app.sample(), daemonAfterGap = daemon.sample()
    usleep(400_000)
    let next = app.sample()
    check(afterGap.rates.isEmpty && !daemonAfterGap.rates.isEmpty && !next.rates.isEmpty, "samplerGapStartsOver")
}

/// Temperatures (the costly part of a sample) are read at most once per `readingEvery` seconds.
func samplerReadsSensorsLessOften() {
    var reads = 0
    let s = Sampler()
    s.readingEvery = 5
    s.readSensors = { reads += 1; return Reading() }
    for _ in 0..<4 { _ = s.sample() }
    let plain = Sampler()
    var plainReads = 0
    plain.readSensors = { plainReads += 1; return Reading() }
    for _ in 0..<3 { _ = plain.sample() }
    check(reads == 1 && plainReads == 3, "samplerReadsSensorsLessOften")
}

/// Events.tail re-reads events.log only when its size or modification time changed.
func eventsTailCachedBySizeAndMtime() {
    try? "2026-11-26 01:00:00 first\n".write(toFile: Paths.events, atomically: false, encoding: .utf8)
    var st = stat()
    stat(Paths.events, &st)
    let first = Events.tail(10)
    // Same size, same modification time: the cached events come back without reading the file again.
    let fd = open(Paths.events, O_WRONLY)
    writeAll(fd, "2026-11-26 01:00:00 FIRST\n")
    close(fd)
    var times = [timespec(tv_sec: st.st_atimespec.tv_sec, tv_nsec: st.st_atimespec.tv_nsec),
                 timespec(tv_sec: st.st_mtimespec.tv_sec, tv_nsec: st.st_mtimespec.tv_nsec)]
    utimensat(AT_FDCWD, Paths.events, &times, 0)
    let cached = Events.tail(10)
    appendLine("2026-11-26 01:00:05 second\n", to: Paths.events)
    let fresh = Events.tail(10)
    check(first.last?["text"] as? String == "first" && cached.last?["text"] as? String == "first"
          && fresh.count == 2 && fresh.last?["text"] as? String == "second" && fresh.first?["text"] as? String == "FIRST",
          "eventsTailCachedBySizeAndMtime")
    unlink(Paths.events)
}

func appSupportTests() {
    historyBucketsTo720()
    historyEventsSince()
    samplerGapStartsOver()
    samplerReadsSensorsLessOften()
    eventsTailCachedBySizeAndMtime()
}
