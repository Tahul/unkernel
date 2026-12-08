// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Simulators (DISPLAY.md SIMS, SIM_OPEN): the devices Xcode has, from
// `xcrun simctl`. A simulator reaches the tab as Xcode's Simulator app does
// everything else: its windows on the session's display, its device's bezel,
// buttons and controls Simulator's own, its touches the pointer's. So all
// there is here is the list and booting; the Session opens Simulator as it
// LAUNCHes any app. Runs on the session's simQueue (simctl takes seconds).
import Foundation

enum Sims {
    /// Simulator's bundle id (Xcode's, in Xcode.app/Contents/Developer/Applications).
    static let app = "com.apple.iphonesimulator"

    @discardableResult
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

    struct Device { let udid, name, runtime, family, state: String }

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
                let t = (x["deviceTypeIdentifier"] as? String ?? "").replacingOccurrences(of: "com.apple.CoreSimulator.SimDeviceType.", with: "")
                let family = t.hasPrefix("iPad") ? "iPad" : t.hasPrefix("Apple-Watch") ? "Watch" : t.hasPrefix("Apple-TV") ? "TV"
                    : t.hasPrefix("Apple-Vision") ? "Vision" : "iPhone"
                out.append(Device(udid: x["udid"] as? String ?? "", name: x["name"] as? String ?? "", runtime: runtime, family: family,
                                  state: x["state"] as? String ?? ""))
            }
        }
        return out
    }

    static func list() -> Data {
        json(devices().map { ["udid": $0.udid, "name": $0.name, "runtime": $0.runtime, "family": $0.family, "state": $0.state] })
    }

    /// Boots `udid` unless it is (Simulator then shows it); nil, or why not.
    static func boot(_ udid: String) -> String? {
        guard let dev = devices().first(where: { $0.udid == udid }) else { return "no such simulator" }
        if dev.state == "Booted" { return nil }
        return run(["simctl", "boot", udid]) == nil ? "simctl boot failed" : nil
    }
}
