// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Stream 0: the session's whole virtual display (DISPLAY.md, Video).
//
// ScreenCaptureKit captures the display at its pixel size, wallpaper and
// desktop excluded (black), without the cursor (the tab draws its own), and
// delivers a frame only when something changed, with its dirty rectangles.
// Each frame's IOSurface-backed buffer goes to VideoEncoder as is (no copy).
// Lossless sessions capture BGRA (VT converts to 4:2:0 in the media engine)
// so that a still region's TILE is cropped from the latest frame's exact
// pixels with no second capture; others capture 420v.
//
// Thread: everything here runs on `queue`, SCK's sample handler queue, so
// frames, tiles, skips and key frame requests are ordered without locks.
// The latest frame stays held (`latest`): tiles crop from it, and a frame
// skipped under back-pressure is encoded from it once the transport drains
// (SCK sends nothing more for a screen that stopped changing).
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
@preconcurrency import AppKit
import ScreenCaptureKit
import UniformTypeIdentifiers

final class Screen: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "kwdisplay.screen", qos: .userInteractive)
    private let displayID: CGDirectDisplayID
    private var stream: SCStream?
    private var encoder: VideoEncoder?
    private var tiles: Tiles?
    private var tileTimer: DispatchSourceTimer?
    private var retryTimer: DispatchSourceTimer?

    private(set) var pixelWidth = 0, pixelHeight = 0
    private var fps = 60
    private var hevc = true
    private var lossless = true
    private var targetBitrate = 0
    private var latest: (pb: CVPixelBuffer, pts: CMTime, captured: Double)?
    private var pendingRects: [Rect] = []
    private var pendingAll = true
    private var pendingFrame = false
    private var wantKey = true
    private var skippedThisSecond = 0
    private var lastAdapt = 0.0

    /// Where records go (the session's sinks): `send(record, class) -> taken`, and the backlog.
    var send: ((Data, RecordClass) -> Bool)?
    var backlog: (() -> Int)?
    /// Window rectangles (pixels) and the focused one's: tiles go where windows are, the focused one first.
    var windowRects: (() -> ([Rect], Rect?))?
    let stats = Stats()

    /// The session's apps: only theirs (and the system's menu bar) are captured.
    var sessionPids: (() -> Set<pid_t>)?

    init(displayID: CGDirectDisplayID) { self.displayID = displayID }

    /// The display without the apps that are not the session's: regular apps
    /// (those with windows of their own) of the Mac's or other sessions', a
    /// window of which macOS may put on this display, and the owners of the
    /// windows below the normal layer (the wallpaper, the desktop's icons, the
    /// Dock's backstop). Their pixels never reach the tab; the menu bar and
    /// its extras (no regular app's) do.
    static func filter(_ content: SCShareableContent, display d: SCDisplay, bounds: CGRect, session: Set<pid_t>) -> SCContentFilter {
        let below = Set(content.windows.filter { $0.windowLayer < 0 && $0.frame.intersects(bounds) }.compactMap { $0.owningApplication?.processID })
        let others = content.applications.filter { a in
            !session.contains(a.processID) && (below.contains(a.processID) || NSRunningApplication(processIdentifier: a.processID)?.activationPolicy == .regular)
        }
        return SCContentFilter(display: d, excludingApplications: others, exceptingWindows: [])
    }

    /// The session's apps changed (one launched, joined or gone): capture follows.
    func appsChanged() {
        guard let s = queue.sync(execute: { stream }) else { return }
        Task {
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
                  let d = content.displays.first(where: { $0.displayID == displayID }) else { return }
            try? await s.updateContentFilter(Self.filter(content, display: d, bounds: CGDisplayBounds(displayID), session: sessionPids?() ?? []))
        }
    }

    /// (Re)starts capture and the encoder for the display's current mode.
    func start(pointsWidth: Int, pointsHeight: Int, scale: Int, fps: Int, hevc: Bool, lossless: Bool, bitrate: Int?) async throws {
        await stop()
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let d = content.displays.first(where: { $0.displayID == displayID }) else { throw KWError("display \(displayID) not shareable yet") }
        let bounds = CGDisplayBounds(displayID)
        let filter = Self.filter(content, display: d, bounds: bounds, session: sessionPids?() ?? [])
        // At most 4K (3840x2160 or its area): the tab scales by codedWidth / width.
        var w = pointsWidth * scale, h = pointsHeight * scale
        let cap = 3840.0 * 2160.0
        if Double(w * h) > cap {
            let f = (cap / Double(w * h)).squareRoot()
            w = Int(Double(w) * f) & ~1; h = Int(Double(h) * f) & ~1
        }
        let cfg = SCStreamConfiguration()
        cfg.width = w
        cfg.height = h
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        cfg.queueDepth = 6
        cfg.pixelFormat = lossless ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.colorSpaceName = CGColorSpace.sRGB
        if !lossless { cfg.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2 }
        cfg.showsCursor = false
        cfg.backgroundColor = .black
        cfg.captureResolution = .best
        cfg.scalesToFit = true
        let rate = bitrate ?? Self.defaultBitrate(w: w, h: h, fps: fps)
        guard let enc = VideoEncoder(width: w, height: h, fps: fps, hevc: hevc, bitrate: rate) else { throw KWError("no hardware encoder for \(w)x\(h)") }
        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        queue.sync {
            pixelWidth = w; pixelHeight = h
            self.fps = fps; self.hevc = hevc; self.lossless = lossless; targetBitrate = rate
            encoder = enc
            tiles = lossless ? Tiles(width: w, height: h) : nil
            latest = nil
            pendingRects = []; pendingAll = true; pendingFrame = false; wantKey = true
            enc.onConfig = { [weak self] c in self?.emitConfig(c) }
            enc.onFrame = { [weak self] f in self?.emitFrame(f) }
            enc.onEncoded = { [weak self] ms in self?.stats.encode.add(ms) }
            stream = s
            startTimers()
        }
        try await s.startCapture()
        log("capture \(w)x\(h) px at \(fps) Hz, \(hevc ? "HEVC" : "H.264"), \(rate / 1_000_000) Mbit/s, \(lossless ? "BGRA + tiles" : "420v")")
    }

    func stop() async {
        let s: SCStream? = queue.sync {
            tileTimer?.cancel(); tileTimer = nil
            retryTimer?.cancel(); retryTimer = nil
            encoder?.invalidate(); encoder = nil
            latest = nil
            defer { stream = nil }
            return stream
        }
        try? await s?.stopCapture()
    }

    static func defaultBitrate(w: Int, h: Int, fps: Int) -> Int {
        // ~0.05 bit a pixel a frame: 4K at 120 Hz 50 Mbit/s, 1080p at 60 Hz 6 Mbit/s.
        max(4_000_000, min(80_000_000, Int(Double(w * h * min(fps, 120)) * 0.05)))
    }

    /// KEYFRAME: the next frame is a key frame and says everything changed
    /// (the tab dropped what it had); now, from the held frame, if the screen is still.
    func requestKeyFrame() {
        queue.async { [self] in
            wantKey = true
            pendingAll = true
            tiles?.markAll(now: monoMs())
            pendingFrame = latest != nil
            encodePending()
        }
    }

    func setBitrate(_ bps: Int) { queue.async { [self] in targetBitrate = bps; encoder?.setBitrate(bps) } }

    // MARK: SCK

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, stream === self.stream,
              let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let a = atts.first, let raw = a[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        // .idle: nothing changed (a still screen sends nothing).
        guard status == .complete, let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        let host = a[.displayTime] as? UInt64 ?? mach_absolute_time()
        let captured = wallMs(host: host)
        let now = monoMs()
        stats.frames += 1
        // SCK's rectangles are in points of the content; the stream may be scaled.
        let k = Double(pixelWidth) / Double(CGDisplayBounds(displayID).width)
        var rects: [Rect] = []
        if let dirty = a[.dirtyRects] as? [NSDictionary] {
            for d in dirty {
                guard let r = CGRect(dictionaryRepresentation: d) else { continue }
                let x0 = max(0, Int((r.minX * k).rounded(.down))), y0 = max(0, Int((r.minY * k).rounded(.down)))
                let x1 = min(pixelWidth, Int((r.maxX * k).rounded(.up))), y1 = min(pixelHeight, Int((r.maxY * k).rounded(.up)))
                if x1 > x0 && y1 > y0 { rects.append(Rect(x: x0, y: y0, w: x1 - x0, h: y1 - y0)) }
            }
        }
        if rects.isEmpty { pendingAll = true } else { pendingRects.append(contentsOf: rects) }
        if let t = tiles { if rects.isEmpty { t.markAll(now: now) } else { for r in rects { t.mark(r, now: now) } } }
        latest = (pb, CMSampleBufferGetPresentationTimeStamp(sb), captured)
        pendingFrame = true
        encodePending()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("capture stopped: \(error.localizedDescription)")
    }

    // MARK: encoding

    /// Encodes the held frame with every rectangle since the last encoded
    /// one, unless the encoder or the transport is behind (then the retry
    /// timer comes back).
    private func encodePending() {
        guard pendingFrame, let l = latest, let enc = encoder else { return }
        let behind = enc.pending >= 2 || (backlog?() ?? 0) > max(256 << 10, targetBitrate / 8 / 4)
        if behind {
            stats.skipped += 1
            skippedThisSecond += 1
            return
        }
        var rects = pendingAll ? [] : pendingRects
        // Many small rectangles cost more bytes than they save the tab.
        if rects.count > 32 { rects = [rects.dropFirst().reduce(rects[0]) { $0.union($1) }] }
        pendingRects.removeAll(keepingCapacity: true)
        pendingAll = false
        pendingFrame = false
        let key = wantKey
        wantKey = false
        enc.encode(l.pb, pts: l.pts, captured: l.captured, rects: rects, key: key)
    }

    private func emitConfig(_ c: VideoEncoder.Config) {
        let j: [String: Any] = ["stream": 0, "codec": c.codec, "codedWidth": c.width, "codedHeight": c.height,
                                "description": c.description.base64EncodedString()]
        log("video config \(c.codec) \(c.width)x\(c.height)")
        _ = send?(record(.videoConfig, json(j)), .control)
    }

    /// On VT's thread. A frame the transport refuses breaks the reference
    /// chain: the next one must be a key frame.
    private func emitFrame(_ f: VideoEncoder.Frame) {
        var b = Bytes(capacity: f.data.count + 32 + f.rects.count * 8)
        b.u32(0)
        b.u8(f.key ? 1 : 0)
        b.f64(f.captured)
        b.u16(UInt16(f.rects.count))
        for r in f.rects { b.u16(UInt16(r.x)); b.u16(UInt16(r.y)); b.u16(UInt16(r.w)); b.u16(UInt16(r.h)) }
        b.bytes(f.data)
        stats.bytes += f.data.count
        if f.key { stats.keys += 1 }
        if send?(record(.videoFrame, b.data), .video(stream: 0, key: f.key)) == false {
            queue.async { [self] in wantKey = true; pendingAll = true }
        }
    }

    private func startTimers() {
        let r = DispatchSource.makeTimerSource(queue: queue)
        let period = max(4, 1000 / max(fps, 1))
        r.schedule(deadline: .now(), repeating: .milliseconds(period), leeway: .milliseconds(1))
        r.setEventHandler { [weak self] in self?.retryTick() }
        r.resume()
        retryTimer = r
        guard tiles != nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + .milliseconds(50), repeating: .milliseconds(50), leeway: .milliseconds(5))
        t.setEventHandler { [weak self] in self?.tileTick() }
        t.resume()
        tileTimer = t
    }

    /// A skipped frame, once the transport drains; and the bitrate, once a second:
    /// down a fifth after a second with skips, back up a tenth after one without.
    private func retryTick() {
        if pendingFrame { encodePending() }
        let now = monoMs()
        guard now - lastAdapt >= 1000, let enc = encoder else { return }
        lastAdapt = now
        if skippedThisSecond > 0 {
            enc.setBitrate(max(1_000_000, enc.bitrate * 4 / 5))
        } else if enc.bitrate < targetBitrate {
            enc.setBitrate(min(targetBitrate, enc.bitrate * 11 / 10))
        }
        skippedThisSecond = 0
    }

    // MARK: tiles

    private func tileTick() {
        guard let t = tiles, let l = latest, let send else { return }
        // Behind on video: the stream first.
        if (backlog?() ?? 0) > 1 << 20 || pendingFrame { return }
        let (wins, focused) = windowRects?() ?? ([], nil)
        let regions = t.due(now: monoMs(), windows: wins, focused: focused, pending: pendingRects)
        guard !regions.isEmpty else { return }
        var budget = 400 << 10 // PNG bytes a tick (8 MB/s at most)
        let t0 = monoMs()
        CVPixelBufferLockBaseAddress(l.pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(l.pb, .readOnly) }
        for r in regions {
            if budget <= 0 || monoMs() - t0 > 20 { break }
            guard let png = Self.png(l.pb, r) else { continue }
            var b = Bytes(capacity: png.count + 16)
            b.u32(0)
            b.u16(UInt16(r.x)); b.u16(UInt16(r.y)); b.u16(UInt16(r.w)); b.u16(UInt16(r.h))
            b.u8(1)
            b.bytes(png)
            if !send(record(.tile, b.data), .tile) { break }
            t.sent(r)
            budget -= png.count
            stats.tiles += 1
            stats.tileBytes += png.count
        }
    }

    /// The region's exact pixels (BGRA, sRGB) as PNG, alpha dropped.
    static func png(_ pb: CVPixelBuffer, _ r: Rect) -> Data? {
        guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
        let stride = CVPixelBufferGetBytesPerRow(pb)
        var px = Data(count: r.w * r.h * 4)
        px.withUnsafeMutableBytes { dst in
            for y in 0..<r.h {
                memcpy(dst.baseAddress! + y * r.w * 4, base + (r.y + y) * stride + r.x * 4, r.w * 4)
            }
        }
        guard let provider = CGDataProvider(data: px as CFData),
              let img = CGImage(width: r.w, height: r.h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: r.w * 4,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGBitmapInfo(rawValue: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue),
                                provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, img, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}

/// Per 64x64-pixel tile: when it last changed and whether its pixels since
/// then went out as a TILE. A tile is due once still for 150 ms, inside a
/// window, and clear of rectangles not yet encoded. Due tiles go out as
/// regions: runs of a row (up to 16 tiles), stacked while the rows below
/// have the same run (up to 4 rows), the focused window's first.
final class Tiles {
    static let size = 64
    static let still = 150.0
    let cols: Int, rows: Int, width: Int, height: Int
    private var changed: [Double]
    private var gen: [UInt32]
    private var sentGen: [UInt32]

    init(width: Int, height: Int) {
        self.width = width; self.height = height
        cols = (width + Self.size - 1) / Self.size
        rows = (height + Self.size - 1) / Self.size
        changed = Array(repeating: 0, count: cols * rows)
        gen = Array(repeating: 1, count: cols * rows)
        sentGen = Array(repeating: 0, count: cols * rows)
    }

    func markAll(now: Double) {
        for i in 0..<gen.count { changed[i] = now; gen[i] &+= 1 }
    }

    func mark(_ r: Rect, now: Double) {
        let c0 = max(0, r.x / Self.size), c1 = min(cols - 1, (r.maxX - 1) / Self.size)
        let r0 = max(0, r.y / Self.size), r1 = min(rows - 1, (r.maxY - 1) / Self.size)
        guard c1 >= c0, r1 >= r0 else { return }
        for y in r0...r1 { for x in c0...c1 { changed[y * cols + x] = now; gen[y * cols + x] &+= 1 } }
    }

    func rect(_ c: Int, _ r: Int) -> Rect {
        let x = c * Self.size, y = r * Self.size
        return Rect(x: x, y: y, w: min(Self.size, width - x), h: min(Self.size, height - y))
    }

    func sent(_ reg: Rect) {
        let c0 = reg.x / Self.size, c1 = (reg.maxX - 1) / Self.size
        let r0 = reg.y / Self.size, r1 = (reg.maxY - 1) / Self.size
        for y in r0...r1 { for x in c0...c1 { sentGen[y * cols + x] = gen[y * cols + x] } }
    }

    func due(now: Double, windows: [Rect], focused: Rect?, pending: [Rect]) -> [Rect] {
        var ready = [Bool](repeating: false, count: cols * rows)
        var any = false
        for y in 0..<rows {
            for x in 0..<cols {
                let i = y * cols + x
                guard gen[i] != sentGen[i], now - changed[i] >= Self.still else { continue }
                let r = rect(x, y)
                // Outside every window the tab shows nothing: nothing to make exact.
                if !windows.contains(where: { $0.intersects(r) }) { sentGen[i] = gen[i]; continue }
                if pending.contains(where: { $0.intersects(r) }) { continue }
                ready[i] = true
                any = true
            }
        }
        guard any else { return [] }
        var regions: [Rect] = []
        for y in 0..<rows {
            var x = 0
            while x < cols {
                guard ready[y * cols + x] else { x += 1; continue }
                var e = x
                while e + 1 < cols && e + 1 - x < 16 && ready[y * cols + e + 1] { e += 1 }
                // Stack the same run from the rows below.
                var bottom = y
                while bottom + 1 < rows && bottom + 1 - y < 4 && (x...e).allSatisfy({ ready[(bottom + 1) * cols + $0] }) { bottom += 1 }
                for yy in y...bottom { for xx in x...e { ready[yy * cols + xx] = false } }
                let a = rect(x, y), b = rect(e, bottom)
                regions.append(a.union(b))
                x = e + 1
            }
        }
        if let f = focused {
            regions.sort { ($0.intersects(f) ? 0 : 1, $0.y, $0.x) < ($1.intersects(f) ? 0 : 1, $1.y, $1.x) }
        }
        return regions
    }
}

final class Stats {
    final class Series {
        private var v: [Double] = []
        private let lock = NSLock()
        func add(_ x: Double) { lock.lock(); v.append(x); if v.count > 20000 { v.removeFirst(10000) }; lock.unlock() }
        func take() -> [Double] { lock.lock(); defer { v = []; lock.unlock() }; return v }
    }
    var frames = 0, skipped = 0, keys = 0, bytes = 0, tiles = 0, tileBytes = 0
    let encode = Series()
    let latency = Series()

    /// One line, and the counters reset.
    func line(seconds: Double) -> String {
        func pct(_ a: [Double], _ p: Double) -> Double { a.isEmpty ? 0 : a.sorted()[min(a.count - 1, Int(Double(a.count) * p))] }
        let e = encode.take(), l = latency.take()
        let s = String(format: "%.1f fps encoded (%d captured, %d skipped, %d key), %.2f Mbit/s video, %d tiles %.2f Mbit/s, encode %.1f/%.1f ms, captured-to-written %.1f/%.1f ms (median/p95)",
                       Double(e.count) / seconds, frames, skipped, keys, Double(bytes) * 8 / seconds / 1e6, tiles,
                       Double(tileBytes) * 8 / seconds / 1e6, pct(e, 0.5), pct(e, 0.95), pct(l, 0.5), pct(l, 0.95))
        frames = 0; skipped = 0; keys = 0; bytes = 0; tiles = 0; tileBytes = 0
        return s
    }
}

struct KWError: Error, CustomStringConvertible {
    let description: String
    init(_ s: String) { description = s }
}

/// Monotonic ms.
func monoMs() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e6 }
