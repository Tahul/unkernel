// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A session's CGVirtualDisplay (private CoreGraphics; Sources/CPrivate). It
// lives as long as the object: releasing the CGVirtualDisplay removes the
// display. Serial numbers come from a small pool (the window server keeps
// per-serial preferences, so reusing them keeps those preferences bounded).
// Created and changed on the main thread (the window server's
// reconfiguration callbacks run there).
import AppKit
import CPrivate

final class VirtualDisplay {
    private static var serials = Set<UInt32>()
    private let display: CGVirtualDisplay
    private let serial: UInt32
    let id: CGDirectDisplayID
    private(set) var width: Int, height: Int, scale: Int, fps: Int

    /// The display's place in the global space (points, top-left origin).
    var bounds: CGRect { CGDisplayBounds(id) }

    init?(width: Int, height: Int, scale: Int, fps: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        let before = Arrangement()
        var s: UInt32 = 1
        while Self.serials.contains(s) { s += 1 }
        let d = CGVirtualDisplayDescriptor()
        d.name = "kwdisplay \(s)"
        // Room for any later DISPLAY_SET: the largest mode at 2x.
        d.maxPixelsWide = 7680
        d.maxPixelsHigh = 4320
        // ~110 points per inch: macOS picks no odd default scaling from it.
        d.sizeInMillimeters = CGSize(width: Double(width) * 25.4 / 110, height: Double(height) * 25.4 / 110)
        d.vendorID = 0x6b77 // "kw"
        d.productID = 0x6470 // "dp"
        d.serialNum = s
        // sRGB primaries and D65.
        d.redPrimary = CGPoint(x: 0.64, y: 0.33)
        d.greenPrimary = CGPoint(x: 0.30, y: 0.60)
        d.bluePrimary = CGPoint(x: 0.15, y: 0.06)
        d.whitePoint = CGPoint(x: 0.3127, y: 0.3290)
        d.queue = DispatchQueue.main
        d.terminationHandler = { _, _ in log("virtual display \(s) terminated by the window server") }
        guard let v = CGVirtualDisplay(descriptor: d) else { return nil }
        display = v
        serial = s
        id = v.displayID
        self.width = width; self.height = height; self.scale = scale; self.fps = fps
        Self.serials.insert(s)
        guard apply(width: width, height: height, scale: scale, fps: fps) else { return nil }
        before.restore(placing: id)
    }

    deinit {
        Self.serials.remove(serial)
    }

    /// One mode, the session's, so the display has no other to fall back to.
    @discardableResult
    func apply(width: Int, height: Int, scale: Int, fps: Int) -> Bool {
        let st = CGVirtualDisplaySettings()
        st.hiDPI = scale >= 2 ? 1 : 0
        st.modes = [CGVirtualDisplayMode(width: UInt(width), height: UInt(height), refreshRate: Double(fps))]
        guard display.apply(st) else { return false }
        self.width = width; self.height = height; self.scale = scale; self.fps = fps
        placeRight()
        return true
    }

    /// Right of every other display, tops aligned with the main display's;
    /// for this login session only (nothing is saved to the preferences).
    func placeRight() {
        var right: CGFloat = 0
        for o in onlineDisplays() where o != id && CGDisplayMirrorsDisplay(o) == kCGNullDirectDisplay { right = max(right, CGDisplayBounds(o).maxX) }
        if bounds.minX == right && bounds.minY == 0 { return }
        var cfg: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&cfg) == .success, let cfg else { return }
        CGConfigureDisplayOrigin(cfg, id, Int32(right), 0)
        if CGCompleteDisplayConfiguration(cfg, .forSession) != .success { CGCancelDisplayConfiguration(cfg) }
    }
}

func onlineDisplays() -> [CGDirectDisplayID] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 32)
    var n: UInt32 = 0
    CGGetOnlineDisplayList(32, &ids, &n)
    return Array(ids.prefix(Int(n)))
}

/// The Mac's displays as they were before a virtual one came: a new display
/// makes the window server pick an arrangement for the new set (on a laptop
/// with an external screen it mirrors the built-in one onto the new display,
/// and moves the main display), so the old one is put back, for the login
/// session, with the new display to the right of it.
private struct Arrangement {
    struct Entry { let id: CGDirectDisplayID; let origin: CGPoint; let mirrors: CGDirectDisplayID }
    let entries: [Entry]

    init() {
        entries = onlineDisplays().map { Entry(id: $0, origin: CGDisplayBounds($0).origin, mirrors: CGDisplayMirrorsDisplay($0)) }
    }

    func restore(placing new: CGDirectDisplayID) {
        let changed = entries.contains { CGDisplayMirrorsDisplay($0.id) != $0.mirrors || CGDisplayBounds($0.id).origin != $0.origin }
            || CGDisplayMirrorsDisplay(new) != kCGNullDirectDisplay
        var right: CGFloat = 0
        for e in entries where e.mirrors == kCGNullDirectDisplay {
            right = max(right, e.origin.x + CGDisplayBounds(e.id).width)
        }
        if !changed && CGDisplayBounds(new).origin == CGPoint(x: right, y: 0) { return }
        var cfg: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&cfg) == .success, let cfg else { return }
        CGConfigureDisplayMirrorOfDisplay(cfg, new, kCGNullDirectDisplay)
        for e in entries {
            CGConfigureDisplayMirrorOfDisplay(cfg, e.id, e.mirrors)
            if e.mirrors == kCGNullDirectDisplay { CGConfigureDisplayOrigin(cfg, e.id, Int32(e.origin.x), Int32(e.origin.y)) }
        }
        CGConfigureDisplayOrigin(cfg, new, Int32(right), 0)
        let r = CGCompleteDisplayConfiguration(cfg, .forSession)
        if r != .success { CGCancelDisplayConfiguration(cfg); log("restoring the display arrangement: \(r.rawValue)") }
    }
}
