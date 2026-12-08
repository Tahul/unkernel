// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// DISPLAY records (node/DISPLAY.md, Records): `u32 length` (type and payload),
// `u8 type`, payload; little-endian. Pure values, used from any thread.
import Foundation

enum In: UInt8 {
    case hello = 0x01, ping, launch, appsGet, windowOp, input, clipboard, quitApp, keyframe,
         displaySet, simsGet, simOpen
    case drop = 0x0f, audioIn, cameraIn
}

enum Out: UInt8 {
    case welcome = 0x40, pong, videoConfig, videoFrame, tile, windows, apps, launched, appExit,
         cursor, clipboard, audio, sims
    case error = 0x4e, shape
}

/// A record larger than this ends the stream (a broken or hostile peer).
let maxRecord = 64 << 20

struct Bytes {
    var data = Data()
    init(capacity: Int = 64) { data.reserveCapacity(capacity) }
    mutating func u8(_ v: UInt8) { data.append(v) }
    mutating func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    mutating func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    mutating func f32(_ v: Float) { u32(v.bitPattern) }
    mutating func f64(_ v: Double) { withUnsafeBytes(of: v.bitPattern.littleEndian) { data.append(contentsOf: $0) } }
    mutating func bytes(_ d: Data) { data.append(d) }
}

struct Reader {
    struct Short: Error {}
    let d: Data
    var o: Int
    init(_ d: Data) { self.d = d; o = d.startIndex }
    var remaining: Int { d.endIndex - o }
    mutating func take(_ n: Int) throws -> Data {
        guard n >= 0, remaining >= n else { throw Short() }
        defer { o += n }
        return d.subdata(in: o..<o + n)
    }
    mutating func u8() throws -> UInt8 { guard remaining >= 1 else { throw Short() }; defer { o += 1 }; return d[o] }
    mutating func u16() throws -> UInt16 { let b = try take(2); return UInt16(b[b.startIndex]) | UInt16(b[b.startIndex + 1]) << 8 }
    mutating func u32() throws -> UInt32 {
        let b = try take(4)
        return b.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) }
    }
    mutating func f32() throws -> Float { Float(bitPattern: try u32()) }
    mutating func f64() throws -> Double {
        let b = try take(8)
        return b.withUnsafeBytes { Double(bitPattern: UInt64(littleEndian: $0.loadUnaligned(as: UInt64.self))) }
    }
}

/// One whole record: length, type, payload.
func record(_ type: Out, _ payload: Data) -> Data {
    var b = Bytes(capacity: payload.count + 5)
    b.u32(UInt32(payload.count + 1))
    b.u8(type.rawValue)
    b.bytes(payload)
    return b.data
}

func json(_ v: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: v, options: [.withoutEscapingSlashes])) ?? Data("null".utf8)
}

func parseJSON(_ d: Data) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] }

/// The wall clock in ms (DISPLAY.md's `captured`, `sent`, `now`).
func wallMs() -> Double { Date().timeIntervalSince1970 * 1000 }

private let timebase: mach_timebase_info_data_t = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return t }()

/// A mach_absolute_time stamp (SCK's displayTime, CMClock host time) as wall clock ms.
func wallMs(host t: UInt64) -> Double {
    let now = mach_absolute_time()
    let ago = now >= t ? Double(now - t) : -Double(t - now)
    return wallMs() - ago * Double(timebase.numer) / Double(timebase.denom) / 1e6
}

func log(_ s: String) {
    let ts = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withTime, .withColonSeparatorInTime, .withFractionalSeconds])
    FileHandle.standardError.write(Data("kwdisplay \(ts) \(s)\n".utf8))
}
