// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// VideoToolbox's hardware encoder for stream 0 (DISPLAY.md, Video): HEVC
// Main or H.264 High, real time, no reordering, low-latency rate control, a
// key frame only at the start and when asked. Frames go in on the session's
// capture queue; VT calls back on its own thread, in order (no reordering),
// and the callback emits VIDEO_CONFIG (when the parameter sets change) then
// VIDEO_FRAME through `emit`, so the two stay ordered.
import CoreMedia
import Foundation
import VideoToolbox

struct Rect: Equatable {
    var x: Int, y: Int, w: Int, h: Int
    var maxX: Int { x + w }
    var maxY: Int { y + h }
    func union(_ o: Rect) -> Rect {
        let x0 = min(x, o.x), y0 = min(y, o.y)
        return Rect(x: x0, y: y0, w: max(maxX, o.maxX) - x0, h: max(maxY, o.maxY) - y0)
    }
    func intersects(_ o: Rect) -> Bool { x < o.maxX && o.x < maxX && y < o.maxY && o.y < maxY }
}

final class VideoEncoder {
    struct Frame { let data: Data; let key: Bool; let captured: Double; let rects: [Rect] }
    struct Config { let codec: String; let width: Int; let height: Int; let description: Data }

    let width: Int, height: Int, hevc: Bool
    private var session: VTCompressionSession?
    private var lastDescription: Data?
    private let lock = NSLock()
    private var inflight = 0
    private(set) var bitrate: Int
    /// Called on VT's thread: a configuration (before the first frame and on change), then frames.
    var onConfig: ((Config) -> Void)?
    var onFrame: ((Frame) -> Void)?
    /// Encode time per frame (submit to output), ms; read by the stats.
    var onEncoded: ((Double) -> Void)?

    init?(width: Int, height: Int, fps: Int, hevc: Bool, bitrate: Int) {
        self.width = width; self.height = height; self.hevc = hevc; self.bitrate = bitrate
        var spec: [CFString: Any] = [
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
            kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
        ]
        var s: VTCompressionSession?
        var st = VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height),
                                            codecType: hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
                                            encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil,
                                            compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s)
        if st != noErr {
            // Low-latency rate control is not offered for every codec and size.
            spec.removeValue(forKey: kVTVideoEncoderSpecification_EnableLowLatencyRateControl)
            log("encoder: no low-latency rate control (\(st)), plain real time")
            st = VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height),
                                            codecType: hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
                                            encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil,
                                            compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s)
        }
        guard st == noErr, let s else { log("encoder: VTCompressionSessionCreate \(st)"); return nil }
        session = s
        func set(_ k: CFString, _ v: Any) {
            let r = VTSessionSetProperty(s, key: k, value: v as CFTypeRef)
            if r != noErr { log("encoder: \(k) refused (\(r))") }
        }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue!)
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse!)
        set(kVTCompressionPropertyKey_ProfileLevel, hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel)
        if !hevc { set(kVTCompressionPropertyKey_H264EntropyMode, kVTH264EntropyMode_CABAC) }
        set(kVTCompressionPropertyKey_ExpectedFrameRate, fps)
        // No periodic key frames: the stream is reliable, a key frame comes on KEYFRAME.
        set(kVTCompressionPropertyKey_MaxKeyFrameInterval, Int32.max)
        set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 0)
        set(kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, kCFBooleanTrue!)
        set(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2)
        // sRGB's curve, as the capture and the PNG tiles have: a tile then matches the video around it.
        set(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB)
        set(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2)
        setBitrate(bitrate)
        VTCompressionSessionPrepareToEncodeFrames(s)
    }

    deinit { invalidate() }

    func invalidate() {
        lock.lock(); let s = session; session = nil; lock.unlock()
        if let s {
            VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(s)
        }
    }

    /// Average and a one-second cap at 1.5x (the cap is what bounds a burst's delay).
    func setBitrate(_ bps: Int) {
        bitrate = bps
        guard let s = session else { return }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: bps as CFTypeRef)
        let limits = [Double(bps) * 1.5 / 8, 1.0] as CFArray
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
    }

    /// Frames submitted and not yet out: the caller skips a frame when the encoder is behind.
    var pending: Int { lock.lock(); defer { lock.unlock() }; return inflight }

    func encode(_ pb: CVPixelBuffer, pts: CMTime, captured: Double, rects: [Rect], key: Bool) {
        guard let s = session else { return }
        lock.lock(); inflight += 1; lock.unlock()
        let props: CFDictionary? = key ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let t0 = monoMs()
        let st = VTCompressionSessionEncodeFrame(s, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid,
                                                 frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sb in
            guard let self else { return }
            self.lock.lock(); self.inflight -= 1; self.lock.unlock()
            self.onEncoded?(monoMs() - t0)
            guard status == noErr, let sb else { if status != noErr { log("encoder: frame \(status)") }; return }
            self.output(sb, captured: captured, rects: rects)
        }
        if st != noErr {
            lock.lock(); inflight -= 1; lock.unlock()
            log("encoder: encode \(st)")
        }
    }

    private func output(_ sb: CMSampleBuffer, captured: Double, rects: [Rect]) {
        guard let fd = CMSampleBufferGetFormatDescription(sb), let bb = CMSampleBufferGetDataBuffer(sb) else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]]
        let key = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        if let desc = Self.description(fd, hevc: hevc), desc != lastDescription {
            lastDescription = desc
            onConfig?(Config(codec: hevc ? Self.hevcCodec(desc) : Self.avcCodec(desc), width: width, height: height, description: desc))
        }
        var len = 0
        var ptr: UnsafeMutablePointer<CChar>?
        guard CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr) == noErr, let ptr else { return }
        var data = Data(count: len)
        if CMBlockBufferIsRangeContiguous(bb, atOffset: 0, length: len) {
            data = Data(bytes: ptr, count: len)
        } else {
            _ = data.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: len, destination: $0.baseAddress!) }
        }
        onFrame?(Frame(data: data, key: key, captured: captured, rects: rects))
    }

    /// The hvcC / avcC box body VT attaches to the format description.
    static func description(_ fd: CMFormatDescription, hevc: Bool) -> Data? {
        guard let atoms = CMFormatDescriptionGetExtension(fd, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any] else { return nil }
        return atoms[hevc ? "hvcC" : "avcC"] as? Data
    }

    /// RFC 6381 / WebCodecs: avc1.PPCCLL from the avcC's profile, constraints, level.
    static func avcCodec(_ c: Data) -> String {
        guard c.count >= 4 else { return "avc1.640033" }
        let b = [UInt8](c)
        return String(format: "avc1.%02X%02X%02X", b[1], b[2], b[3])
    }

    /// ISO/IEC 14496-15 Annex E: hvc1.[space]profile.compat(bit-reversed hex).tier+level.constraints
    /// (trailing zero bytes dropped), from the hvcC's general_* fields.
    static func hevcCodec(_ c: Data) -> String {
        guard c.count >= 13 else { return "hvc1.1.6.L153.B0" }
        let b = [UInt8](c)
        let space = b[1] >> 6, tier = (b[1] >> 5) & 1, profile = b[1] & 0x1f
        var compat = UInt32(b[2]) << 24 | UInt32(b[3]) << 16 | UInt32(b[4]) << 8 | UInt32(b[5])
        var rev: UInt32 = 0
        for _ in 0..<32 { rev = rev << 1 | (compat & 1); compat >>= 1 }
        var cons = Array(b[6...11])
        while let l = cons.last, l == 0 { cons.removeLast() }
        var s = "hvc1." + (space == 0 ? "" : String(UnicodeScalar(UInt8(64) + space))) + "\(profile)."
        s += String(rev, radix: 16, uppercase: true) + "." + (tier == 0 ? "L" : "H") + "\(b[12])"
        for x in cons { s += String(format: ".%02X", x) }
        return s
    }
}
