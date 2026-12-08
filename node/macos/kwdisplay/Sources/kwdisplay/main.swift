// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwdisplay [--socket PATH] [--wt-port N|off] [--grace SECONDS] [--pointer pid|hid]
//
// A background app (LSUIElement, no Dock icon) in the node user's GUI
// session: the unix socket kwnode relays DISPLAY streams to, one session
// per tab (node/DISPLAY.md), and a WebTransport server for their media.
// Defaults, or KWDISPLAY_SOCKET, KWDISPLAY_WT_PORT, KWDISPLAY_GRACE:
// ~/Library/Application Support/kwdisplay/kwdisplay.sock, UDP 7444, 300 s;
// --pointer (KWDISPLAY_POINTER) how input reaches apps (Input.swift): pid,
// the default, leaves the Mac's pointer alone; hid is real input, for a Mac
// that is a node only.
// SIGTERM or SIGINT ends every session (its apps quit, its display goes).
import AppKit
import ApplicationServices

let env = ProcessInfo.processInfo.environment
var socketPath = env["KWDISPLAY_SOCKET"]
    ?? FileManager.default.homeDirectoryForCurrentUser.path + "/Library/Application Support/kwdisplay/kwdisplay.sock"
var wtPort = env["KWDISPLAY_WT_PORT"] ?? "7444"
var grace = Int(env["KWDISPLAY_GRACE"] ?? "") ?? 300
Input.pointer = Input.Pointer(rawValue: env["KWDISPLAY_POINTER"] ?? "") ?? .pid
var argv = CommandLine.arguments.dropFirst().makeIterator()
while let a = argv.next() {
    switch a {
    case "--socket": socketPath = argv.next() ?? socketPath
    case "--wt-port": wtPort = argv.next() ?? wtPort
    case "--grace": grace = Int(argv.next() ?? "") ?? grace
    case "--pointer":
        guard let p = Input.Pointer(rawValue: argv.next() ?? "") else {
            FileHandle.standardError.write(Data("kwdisplay: --pointer pid|hid\n".utf8))
            exit(2)
        }
        Input.pointer = p
    case "-h", "--help":
        print("usage: kwdisplay [--socket PATH] [--wt-port N|off] [--grace SECONDS] [--pointer pid|hid]")
        exit(0)
    default:
        FileHandle.standardError.write(Data("kwdisplay: unknown argument \(a)\n".utf8))
        exit(2)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// No App Nap or timer coalescing: capture, polling and input are latency-bound.
let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
                                                     reason: "kwdisplay sessions")

// The grants live with the bundle (kwdisplay.app). Asking shows the
// system's prompt once in this GUI session (approve it there, e.g. through
// Screen Sharing on a headless Mac); a grant takes effect at the next start.
if !CGPreflightScreenCaptureAccess() {
    log("no Screen Recording permission: asking (System Settings, Privacy & Security, Screen & System Audio Recording)")
    CGRequestScreenCaptureAccess()
}
if !AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) {
    log("no Accessibility permission: asking (System Settings, Privacy & Security, Accessibility)")
}

Manager.shared.grace = max(0, grace)
Manager.shared.start()
Cursor.shared.start()
Clipboard.shared.start()

if wtPort != "off", let p = UInt16(wtPort) {
    do {
        WebTransportHub.shared = try WebTransportHub(port: p)
        log("webtransport: UDP port \(WebTransportHub.shared!.port), path /\(WebTransportHub.path)")
    } catch {
        log("webtransport: not started (\(error)); sessions run on their streams")
    }
}

let server = Server(path: socketPath)
do {
    try server.start { c in Manager.shared.accept(c) }
    log("listening on \(socketPath)")
} catch {
    log("socket \(socketPath): \(error)")
    exit(1)
}

var quitting = false
func quit(_ sig: Int32) {
    guard !quitting else { return }
    quitting = true
    log("signal \(sig): ending every session")
    Manager.shared.endAll {
        WebTransportHub.shared?.stop()
        unlink(socketPath)
        exit(0)
    }
}
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    s.setEventHandler { quit(sig) }
    s.resume()
    signalSources.append(s)
}
signal(SIGPIPE, SIG_IGN)

app.run()
_ = activity
