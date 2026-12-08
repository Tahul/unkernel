// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// AUDIO stream 0: the session's apps' sound, mixed, as Opus (DISPLAY.md).
// A ScreenCaptureKit stream of its own captures the audio of the session's
// apps only (a filter of the display including those applications; the
// video stream's filter must show every window, menu bar included, so it
// cannot be that filter). AudioToolbox's Opus encoder makes 10 ms packets
// at 48 kHz stereo. Runs on its own queue; idle (no stream) while the
// session has no apps.
import AudioToolbox
import CoreMedia
@preconcurrency import ScreenCaptureKit

final class AudioCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "kwdisplay.audio", qos: .userInteractive)
    private let displayID: CGDirectDisplayID
    private var stream: SCStream?
    private var pids: Set<pid_t> = []
    private var opus: Opus?
    var send: ((Data) -> Void)?

    init(displayID: CGDirectDisplayID) { self.displayID = displayID }

    /// The session's apps changed: capture theirs (none: stop).
    func update(pids new: Set<pid_t>) async {
        guard new != pids else { return }
        pids = new
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let d = content.displays.first(where: { $0.displayID == displayID }) else { return }
            let apps = content.applications.filter { new.contains($0.processID) }
            if apps.isEmpty {
                try? await stream?.stopCapture()
                stream = nil
                return
            }
            let filter = SCContentFilter(display: d, including: apps, exceptingWindows: [])
            if let s = stream {
                try await s.updateContentFilter(filter)
                return
            }
            let cfg = SCStreamConfiguration()
            cfg.capturesAudio = true
            cfg.sampleRate = 48000
            cfg.channelCount = 2
            cfg.excludesCurrentProcessAudio = true
            // The video of this stream is unused: as small and rare as SCK allows.
            cfg.width = 2
            cfg.height = 2
            cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            cfg.queueDepth = 3
            let s = SCStream(filter: filter, configuration: cfg, delegate: self)
            try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
            try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            try await s.startCapture()
            stream = s
        } catch {
            log("audio capture: \(error.localizedDescription)")
        }
    }

    func stop() async {
        try? await stream?.stopCapture()
        stream = nil
        pids = []
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sb.isValid else { return }
        if opus == nil { opus = Opus() }
        guard let opus else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sb)
        let captured = wallMs(host: CMClockConvertHostTimeToSystemUnits(pts))
        opus.push(sb, captured: captured) { [weak self] packet, t in
            var b = Bytes(capacity: packet.count + 12)
            b.u32(0)
            b.f64(t)
            b.bytes(packet)
            self?.send?(b.data)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) { log("audio capture stopped: \(error.localizedDescription)") }
}

/// Float PCM in (any layout SCK gives), Opus packets out (10 ms, 48 kHz, stereo).
final class Opus {
    static let frames = 480
    private var conv: AudioConverterRef?
    private var pcm: [Float] = [] // interleaved stereo
    private var pcmStart = 0.0 // wall ms of pcm[0]
    /// One packet's samples, handed to the converter's input callback.
    private let feed = UnsafeMutablePointer<Float>.allocate(capacity: frames * 2)
    private var feedFull = false

    init?() {
        var inF = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM,
                                              mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
                                              mBytesPerPacket: 8, mFramesPerPacket: 1, mBytesPerFrame: 8,
                                              mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
        var outF = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatOpus, mFormatFlags: 0,
                                               mBytesPerPacket: 0, mFramesPerPacket: UInt32(Self.frames), mBytesPerFrame: 0,
                                               mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
        let st = AudioConverterNew(&inF, &outF, &conv)
        guard st == noErr, let conv else { log("opus: AudioConverterNew \(st)"); return nil }
        var rate: UInt32 = 128_000
        AudioConverterSetProperty(conv, kAudioConverterEncodeBitRate, 4, &rate)
    }

    deinit {
        if let conv { AudioConverterDispose(conv) }
        feed.deallocate()
    }

    func push(_ sb: CMSampleBuffer, captured: Double, out: (Data, Double) -> Void) {
        guard let fd = CMSampleBufferGetFormatDescription(sb),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0 else { return }
        let n = CMSampleBufferGetNumSamples(sb)
        let ch = Int(asbd.mChannelsPerFrame)
        let planar = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
        var size = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: &size, bufferListOut: nil, bufferListSize: 0,
                                                                blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: nil)
        let abl = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 16)
        defer { abl.deallocate() }
        var block: CMBlockBuffer?
        guard CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sb, bufferListSizeNeededOut: nil, bufferListOut: abl.assumingMemoryBound(to: AudioBufferList.self),
                                                                      bufferListSize: size, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil,
                                                                      flags: 0, blockBufferOut: &block) == noErr else { return }
        let list = UnsafeMutableAudioBufferListPointer(abl.assumingMemoryBound(to: AudioBufferList.self))
        if pcm.isEmpty { pcmStart = captured }
        pcm.reserveCapacity(pcm.count + n * 2)
        for i in 0..<n {
            for c in 0..<2 {
                let cc = min(c, ch - 1)
                let v: Float
                if planar { v = list[cc].mData!.assumingMemoryBound(to: Float.self)[i] }
                else { v = list[0].mData!.assumingMemoryBound(to: Float.self)[i * ch + cc] }
                pcm.append(v)
            }
        }
        while pcm.count >= Self.frames * 2 {
            pcm.withUnsafeBufferPointer { feed.update(from: $0.baseAddress!, count: Self.frames * 2) }
            feedFull = true
            pcm.removeFirst(Self.frames * 2)
            if let p = encode() { out(p, pcmStart) }
            pcmStart += Double(Self.frames) / 48
        }
    }

    private func encode() -> Data? {
        guard let conv else { return nil }
        var outBuf = [UInt8](repeating: 0, count: 4000)
        var packets: UInt32 = 1
        var desc = AudioStreamPacketDescription()
        let st = outBuf.withUnsafeMutableBytes { ob -> OSStatus in
            var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(ob.count), mData: ob.baseAddress))
            return AudioConverterFillComplexBuffer(conv, { _, ioPackets, ioData, _, user in
                let me = Unmanaged<Opus>.fromOpaque(user!).takeUnretainedValue()
                if !me.feedFull { ioPackets.pointee = 0; return 1 } // no more now (not an error to the converter)
                ioPackets.pointee = UInt32(Opus.frames)
                ioData.pointee.mNumberBuffers = 1
                ioData.pointee.mBuffers.mNumberChannels = 2
                ioData.pointee.mBuffers.mDataByteSize = UInt32(Opus.frames * 8)
                ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(me.feed)
                me.feedFull = false
                return noErr
            }, Unmanaged.passUnretained(self).toOpaque(), &packets, &list, &desc)
        }
        guard (st == noErr || st == 1), packets == 1, desc.mDataByteSize > 0 else { return nil }
        return Data(outBuf[Int(desc.mStartOffset)..<Int(desc.mStartOffset) + Int(desc.mDataByteSize)])
    }

}
