import AVFoundation
import AppKit
import ImageIO
import UniformTypeIdentifiers
import WebKit

/// `--record` and `--gif`: a clip of the off-screen page. The page animates on its own clock, so frames are
/// taken on a timer and each is placed at the time it was taken. Every output frame shows the latest
/// picture taken by its time, so a slow capture shows as a held frame, never as slow motion, and a clip of
/// S seconds always holds S × fps frames.
final class Recorder {
    enum Format { case mp4, gif }

    struct Result { let frames: Int; let captures: Int; let width: Int; let height: Int; let seconds: Double }

    private let url: URL
    private let format: Format
    private let seconds: Double
    private let fps: Double
    private let width: Int
    private let height: Int
    private let total: Int

    /// Scaling and encoding run here, so the capture timer on the main thread stays on time.
    private let encode = DispatchQueue(label: "heat.record", qos: .userInitiated)
    private var timer: DispatchSourceTimer?
    private var t0 = 0.0
    private var inFlight = false
    private var stopped = false
    private var captures = 0
    private var done: ((Swift.Result<Result, RecordError>) -> Void)?

    // Owned by `encode`.
    private var sink: FrameSink?
    private var slot = 0
    private var last: CGImage?
    private var failure: String?

    struct RecordError: Error { let why: String }

    /// `width` × `height`: the clip's size in pixels.
    init(path: String, format: Format, seconds: Double, fps: Double, width: Int, height: Int) {
        url = URL(fileURLWithPath: path)
        self.format = format
        self.seconds = seconds
        self.fps = fps
        // H.264 wants even sides.
        self.width = format == .mp4 ? width & ~1 : width
        self.height = format == .mp4 ? height & ~1 : height
        total = max(1, Int((seconds * fps).rounded()))
    }

    /// Start taking frames of `webView` now; `done` runs on the main thread once the file is written.
    func start(_ webView: WKWebView, done: @escaping (Swift.Result<Result, RecordError>) -> Void) {
        self.done = done
        do {
            try? FileManager.default.removeItem(at: url)
            sink = format == .mp4 ? try MP4Sink(url: url, width: width, height: height, fps: fps)
                                  : try GIFSink(url: url, count: total, fps: fps)
        } catch {
            done(.failure(RecordError(why: "couldn't start \(url.lastPathComponent): \((error as? RecordError)?.why ?? error.localizedDescription)")))
            return
        }
        let scale = webView.window?.backingScaleFactor ?? 2
        let conf = WKSnapshotConfiguration()
        conf.afterScreenUpdates = true
        // WebKit draws the picture at the clip's own size, so little is left to scale per frame.
        conf.snapshotWidth = NSNumber(value: Double(width) / Double(scale))
        t0 = Recorder.now()
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now(), repeating: 1 / fps, leeway: .milliseconds(2))
        t.setEventHandler { [weak self, weak webView] in
            guard let self, let webView else { return }
            let at = Recorder.now() - self.t0
            if at >= self.seconds { self.stop(); return }
            guard !self.inFlight else { return }          // the last picture is still being taken: hold it
            self.inFlight = true
            webView.takeSnapshot(with: conf) { image, _ in
                self.inFlight = false
                if let cg = image?.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                    self.captures += 1
                    self.encode.async { self.place(cg, at: at) }
                }
                if self.stopped { self.finish() }
            }
        }
        timer = t
        t.resume()
    }

    private static func now() -> Double { Double(Procs.monotonicNs()) / 1e9 }

    private func stop() {
        guard !stopped else { return }
        stopped = true
        timer?.cancel()
        timer = nil
        if !inFlight { finish() }                         // else the picture being taken finishes it
    }

    private func finish() {
        let captures = self.captures
        encode.async { [self] in
            if last == nil && failure == nil { failure = "no frame could be taken of the page" }
            while failure == nil && slot < total { emit(last!) }
            let fail = failure
            let reply: (Bool) -> Void = { ok in
                DispatchQueue.main.async {
                    if let fail { self.done?(.failure(RecordError(why: fail))) }
                    else if !ok { self.done?(.failure(RecordError(why: "couldn't write \(self.url.path)"))) }
                    else {
                        self.done?(.success(Result(frames: self.total, captures: captures, width: self.width,
                                                   height: self.height, seconds: Double(self.total) / self.fps)))
                    }
                }
            }
            if let sink, fail == nil { sink.finish(reply) } else { reply(false) }
        }
    }

    /// A picture taken at `at` seconds: every frame due before then shows the picture before it.
    private func place(_ image: CGImage, at: Double) {
        guard failure == nil else { return }
        guard let scaled = scaled(image) else { failure = "couldn't scale a frame"; return }
        while failure == nil && slot < total && Double(slot) / fps < at { emit(last ?? scaled) }
        last = scaled
    }

    private func emit(_ image: CGImage) {
        do { try sink?.add(image, index: slot) } catch { failure = (error as? RecordError)?.why ?? error.localizedDescription }
        slot += 1
    }

    /// The picture at the clip's size, in sRGB.
    private func scaled(_ image: CGImage) -> CGImage? {
        if image.width == width && image.height == height, image.colorSpace?.name == CGColorSpace.sRGB { return image }
        guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return ctx.makeImage()
    }
}

private protocol FrameSink {
    func add(_ image: CGImage, index: Int) throws
    func finish(_ done: @escaping (Bool) -> Void)
}

/// H.264 in an MP4, one frame every 1/fps s.
private final class MP4Sink: FrameSink {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor
    private let width: Int, height: Int
    private let timescale: CMTimeScale
    private let step: CMTimeValue

    init(url: URL, width: Int, height: Int, fps: Double) throws {
        self.width = width
        self.height = height
        // Frame times in a scale that holds 1/fps exactly for whole and common fractional rates.
        timescale = 600 * 1000
        step = CMTimeValue((Double(timescale) / fps).rounded())
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let bits = max(2_000_000, Int(Double(width * height) * fps * 0.2))   // enough to keep small text sharp
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bits,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoExpectedSourceFrameRateKey: fps,
                AVVideoMaxKeyFrameIntervalKey: Int((fps * 2).rounded()),
            ],
        ])
        input.expectsMediaDataInRealTime = false
        adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
        ])
        guard writer.canAdd(input) else { throw Recorder.RecordError(why: "the video writer refused the settings") }
        writer.add(input)
        guard writer.startWriting() else {
            throw Recorder.RecordError(why: writer.error?.localizedDescription ?? "the video writer didn't start")
        }
        writer.startSession(atSourceTime: .zero)
    }

    func add(_ image: CGImage, index: Int) throws {
        var waited = 0
        while !input.isReadyForMoreMediaData {
            guard writer.status == .writing, waited < 5000 else { throw Recorder.RecordError(why: "the video writer stopped taking frames") }
            usleep(1000)
            waited += 1
        }
        var buffer: CVPixelBuffer?
        guard let pool = adaptor.pixelBufferPool, CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess,
              let pb = buffer else { throw Recorder.RecordError(why: "no frame buffer for the video") }
        CVBufferSetAttachment(pb, kCVImageBufferCGColorSpaceKey, CGColorSpace(name: CGColorSpace.sRGB)!, .shouldPropagate)
        CVPixelBufferLockBaseAddress(pb, [])
        defer { CVPixelBufferUnlockBaseAddress(pb, []) }
        guard let ctx = CGContext(data: CVPixelBufferGetBaseAddress(pb), width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: CVPixelBufferGetBytesPerRow(pb), space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { throw Recorder.RecordError(why: "couldn't draw a video frame") }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(index) * step, timescale: timescale)) else {
            throw Recorder.RecordError(why: writer.error?.localizedDescription ?? "the video writer refused a frame")
        }
    }

    func finish(_ done: @escaping (Bool) -> Void) {
        input.markAsFinished()
        writer.finishWriting { [writer] in done(writer.status == .completed) }
    }
}

/// An animated GIF that loops forever. GIF delays are whole hundredths of a second, so each frame gets
/// the hundredths that keep the running total on time (at 12 fps: 8, 9, 8, 8, 9, 8 …).
private final class GIFSink: FrameSink {
    private let dest: CGImageDestination
    private let fps: Double

    init(url: URL, count: Int, fps: Double) throws {
        guard let d = CGImageDestinationCreateWithURL(url as CFURL, UTType.gif.identifier as CFString, count, nil) else {
            throw Recorder.RecordError(why: "couldn't create the GIF")
        }
        dest = d
        self.fps = fps
        CGImageDestinationSetProperties(dest, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)
    }

    func add(_ image: CGImage, index: Int) throws {
        let cs = (Double(index + 1) * 100 / fps).rounded() - (Double(index) * 100 / fps).rounded()
        let delay = max(1, cs) / 100
        CGImageDestinationAddImage(dest, compact(image), [kCGImagePropertyGIFDictionary: [
            kCGImagePropertyGIFDelayTime: delay, kCGImagePropertyGIFUnclampedDelayTime: delay,
        ]] as CFDictionary)
    }

    /// The GIF keeps every frame until it is written at the end; kept as PNG data (decoded only then), a
    /// frame takes about a tenth of a megabyte instead of several. A held frame reuses the last one.
    private var lastSource: CGImage?
    private var lastCompact: CGImage?
    private func compact(_ image: CGImage) -> CGImage {
        if let s = lastSource, s === image, let c = lastCompact { return c }
        let data = NSMutableData()
        guard let d = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return image }
        CGImageDestinationAddImage(d, image, nil)
        guard CGImageDestinationFinalize(d), let src = CGImageSourceCreateWithData(data, nil),
              let c = CGImageSourceCreateImageAtIndex(src, 0, [kCGImageSourceShouldCache: false] as CFDictionary) else { return image }
        (lastSource, lastCompact) = (image, c)
        return c
    }

    func finish(_ done: @escaping (Bool) -> Void) { done(CGImageDestinationFinalize(dest)) }
}
