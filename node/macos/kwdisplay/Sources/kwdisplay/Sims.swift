// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Simulators (DISPLAY.md SIMS, SIM_OPEN, SIM_INPUT, SIM_CLOSE) through
// baguette's server, no code of its: per open simulator one WebSocket to
// `baguette serve` (KWDISPLAY_BAGUETTE_URL, default http://127.0.0.1:8421;
// started here as a subprocess when nothing answers), `/simulators/UDID/
// stream?format=avcc`: binary messages `u8 tag` (1 avcC, 2 key frame, 3
// delta, 4 JPEG seed) and the payload; text messages back, its JSON control
// (force_idr) and gesture lines (baguette's `input` wire format). Not
// `baguette stream`: 0.1.77 traps at its start (dispatch_main in an async
// command). Each simulator's picture is a video stream of its own (1, 2,
// ...). The sockets' callbacks run on URLSession's queue; the rest on the
// session's queue.
import Foundation

final class Sims {
    final class Open {
        let udid: String
        let stream: UInt32
        let ws: URLSessionWebSocketTask
        var width = 0, height = 0
        init(udid: String, stream: UInt32, ws: URLSessionWebSocketTask) {
            self.udid = udid; self.stream = stream; self.ws = ws
        }
    }

    private var open: [String: Open] = [:]
    private var nextStream: UInt32 = 1
    private let fps: Int
    var send: ((Data, RecordClass) -> Bool)?

    init(fps: Int) { self.fps = min(fps, 60) }

    static let serverURL = ProcessInfo.processInfo.environment["KWDISPLAY_BAGUETTE_URL"] ?? "http://127.0.0.1:8421"
    private static var served: Process?

    /// baguette's server, started (and waited for) if nothing answers.
    static func ensureServer() -> Bool {
        func up() -> Bool {
            guard let u = URL(string: serverURL + "/simulators") else { return false }
            var r = URLRequest(url: u, timeoutInterval: 1)
            r.httpMethod = "HEAD"
            let sem = DispatchSemaphore(value: 0)
            var ok = false
            URLSession.shared.dataTask(with: r) { _, resp, _ in ok = resp != nil; sem.signal() }.resume()
            sem.wait()
            return ok
        }
        if up() { return true }
        guard served == nil, let bag = baguette, let u = URL(string: serverURL), let port = u.port else { return false }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: bag)
        p.arguments = ["serve", "--port", "\(port)", "--host", u.host ?? "127.0.0.1"]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return false }
        served = p
        for _ in 0..<50 { if up() { return true }; Thread.sleep(forTimeInterval: 0.1) }
        return false
    }

    static var baguette: String? {
        if let p = ProcessInfo.processInfo.environment["KWDISPLAY_BAGUETTE"] { return p }
        return ["/opt/homebrew/bin/baguette", "/usr/local/bin/baguette"].first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    static func run(_ args: [String]) -> Data? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        p.arguments = args
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let d = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return p.terminationStatus == 0 ? d : nil
    }

    struct Device { let udid, name, runtime, family, state, type: String }

    static func devices() -> [Device] {
        guard let d = run(["simctl", "list", "devices", "--json"]), let j = parseJSON(d), let all = j["devices"] as? [String: [[String: Any]]] else { return [] }
        var out: [Device] = []
        for (rt, list) in all.sorted(by: { $0.key < $1.key }) {
            // com.apple.CoreSimulator.SimRuntime.iOS-26-5 -> iOS 26.5
            var runtime = rt.replacingOccurrences(of: "com.apple.CoreSimulator.SimRuntime.", with: "")
            if let dash = runtime.firstIndex(of: "-") {
                runtime = runtime[..<dash] + " " + runtime[runtime.index(after: dash)...].replacingOccurrences(of: "-", with: ".")
            }
            for x in list where x["isAvailable"] as? Bool ?? true {
                let type = x["deviceTypeIdentifier"] as? String ?? ""
                let t = type.replacingOccurrences(of: "com.apple.CoreSimulator.SimDeviceType.", with: "")
                let family = t.hasPrefix("iPad") ? "iPad" : t.hasPrefix("Apple-Watch") ? "Watch" : t.hasPrefix("Apple-TV") ? "TV"
                    : t.hasPrefix("Apple-Vision") ? "Vision" : "iPhone"
                out.append(Device(udid: x["udid"] as? String ?? "", name: x["name"] as? String ?? "", runtime: runtime, family: family,
                                  state: x["state"] as? String ?? "", type: type))
            }
        }
        return out
    }

    /// The device type's screen: pixels and scale (its profile.plist).
    static func screen(type: String) -> (Int, Int, Int)? {
        guard let d = run(["simctl", "list", "devicetypes", "--json"]), let j = parseJSON(d), let types = j["devicetypes"] as? [[String: Any]],
              let t = types.first(where: { $0["identifier"] as? String == type }), let path = t["bundlePath"] as? String,
              let p = NSDictionary(contentsOfFile: path + "/Contents/Resources/profile.plist") else { return nil }
        guard let w = p["mainScreenWidth"] as? Int, let h = p["mainScreenHeight"] as? Int else { return nil }
        return (w, h, p["mainScreenScale"] as? Int ?? Int(p["mainScreenScale"] as? Double ?? 3))
    }

    func list() -> Data {
        json(Self.devices().map { ["udid": $0.udid, "name": $0.name, "runtime": $0.runtime, "family": $0.family, "state": $0.state] })
    }

    /// SIM_WINDOW's JSON, or an error's.
    func open(udid: String, boot: Bool) -> [String: Any] {
        if let o = open[udid] {
            return ["udid": udid, "stream": o.stream, "width": o.width, "height": o.height, "title": udid]
        }
        guard let dev = Self.devices().first(where: { $0.udid == udid }) else { return ["udid": udid, "error": "no such simulator"] }
        if dev.state != "Booted" {
            guard boot else { return ["udid": udid, "error": "not booted"] }
            guard Self.run(["simctl", "boot", udid]) != nil else { return ["udid": udid, "error": "simctl boot failed"] }
        }
        let (pw, ph, scale) = Self.screen(type: dev.type) ?? (0, 0, 3)
        guard Self.ensureServer() else { return ["udid": udid, "error": "baguette's server does not answer at \(Self.serverURL)"] }
        guard let url = URL(string: Self.serverURL.replacingOccurrences(of: "http", with: "ws") + "/simulators/\(udid)/stream?format=avcc") else {
            return ["udid": udid, "error": "bad baguette URL"]
        }
        let stream = nextStream
        nextStream += 1
        let ws = URLSession.shared.webSocketTask(with: url)
        ws.maximumMessageSize = maxRecord
        let o = Open(udid: udid, stream: stream, ws: ws)
        o.width = scale > 0 ? pw / scale : pw
        o.height = scale > 0 ? ph / scale : ph
        open[udid] = o
        ws.resume()
        ws.send(.string("{\"type\":\"set_fps\",\"fps\":\(fps)}")) { _ in }
        // A key frame to start with (an idle simulator sends nothing until it changes).
        ws.send(.string("{\"type\":\"force_idr\"}")) { _ in }
        Self.receive(ws, stream: stream, width: pw, height: ph, send: send)
        return ["udid": udid, "stream": stream, "width": o.width, "height": o.height, "scale": scale, "title": dev.name]
    }

    private static func receive(_ ws: URLSessionWebSocketTask, stream: UInt32, width: Int, height: Int, send: ((Data, RecordClass) -> Bool)?) {
        ws.receive { result in
            guard case .success(let m) = result else { return } // closed: SIM_CLOSE, or baguette went
            if case .data(let body) = m, let tag = body.first {
                let payload = Data(body.dropFirst())
                switch tag {
                case 1:
                    let j: [String: Any] = ["stream": stream, "codec": VideoEncoder.avcCodec(payload), "codedWidth": width, "codedHeight": height,
                                            "description": payload.base64EncodedString()]
                    _ = send?(record(.videoConfig, json(j)), .control)
                case 2, 3:
                    var b = Bytes(capacity: payload.count + 16)
                    b.u32(stream)
                    b.u8(tag == 2 ? 1 : 0)
                    b.f64(wallMs())
                    b.u16(0)
                    b.bytes(payload)
                    _ = send?(record(.videoFrame, b.data), .video(stream: stream, key: tag == 2))
                default: break // the JPEG seed: the tab waits for the key frame
                }
            }
            receive(ws, stream: stream, width: width, height: height, send: send)
        }
    }

    func input(_ payload: Data) -> String? {
        guard var j = parseJSON(payload), let udid = j["udid"] as? String else { return "SIM_INPUT without udid" }
        guard let o = open[udid] else { return "simulator \(udid) is not open" }
        j.removeValue(forKey: "udid")
        o.ws.send(.string(String(decoding: json(j), as: UTF8.self))) { e in if let e { log("baguette input: \(e)") } }
        return nil
    }

    func keyframe(stream: UInt32) {
        guard let o = open.values.first(where: { $0.stream == stream }) else { return }
        o.ws.send(.string("{\"type\":\"force_idr\"}")) { _ in }
    }

    func close(udid: String, shutdown: Bool) {
        if let o = open.removeValue(forKey: udid) { o.ws.cancel(with: .goingAway, reason: nil) }
        if shutdown { _ = Self.run(["simctl", "shutdown", udid]) }
    }

    func closeAll() { for u in Array(open.keys) { close(udid: u, shutdown: false) } }
}
