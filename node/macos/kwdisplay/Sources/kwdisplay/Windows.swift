// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WINDOWS: every window on a session's display, front to back, in points
// from the display's top-left corner (DISPLAY.md). The window server's list
// (CGWindowListCopyWindowInfo) is polled: every 100 ms when quiet, at the
// display's rate for a second after anything stirs (an AX notification of
// the session's apps, input, a captured frame). The kind of a layer-0 window
// comes from its AX role (sheet, popover, dialog), looked up once per window.
// Each window's outline (Outlines.swift) is measured 200 ms after it appears
// or its size changes, one capture at a time per window; a mask goes out as
// SHAPE before the WINDOWS that names it. Runs on the session's queue.
import AppKit

struct WindowInfo: Equatable {
    var id: CGWindowID
    var pid: pid_t
    var app: String
    var bundle: String
    var title: String
    var frame: CGRect // global points
    var layer: Int
    var kind: String
    var parent: CGWindowID?
    var focused: Bool
    var minimized: Bool
}

final class WindowTracker {
    private let queue: DispatchQueue
    private let bounds: () -> CGRect
    private let fps: () -> Int
    private var timer: DispatchSourceTimer?
    private var fastUntil = 0.0
    private var fast = false
    private var kinds: [CGWindowID: (kind: String, parent: CGWindowID?)] = [:]
    private var axSeen: [pid_t: Double] = [:]
    private var elements: [CGWindowID: AXUIElement] = [:]
    private var lastJSON = Data()
    private var bundles: [pid_t: String] = [:]
    /// Front to back; minimized ones last. On the session's queue.
    private(set) var list: [WindowInfo] = [] {
        didSet { snapLock.lock(); snap = list; snapLock.unlock() }
    }
    private var snap: [WindowInfo] = []
    private let snapLock = NSLock()
    /// `list`, from any thread.
    var snapshot: [WindowInfo] { snapLock.lock(); defer { snapLock.unlock() }; return snap }
    /// The session's apps: their minimized windows stay listed.
    var sessionPids: () -> Set<pid_t> = { [] }
    /// Per pid: a regular app (windows of its own), asked once.
    private var regular: [pid_t: Bool] = [:]
    var onChange: ((Data) -> Void)?
    /// The display's scale (outlines are measured in its pixels).
    var scale: () -> Int = { 1 }
    /// SHAPE: window, serial, PNG.
    var onShape: ((CGWindowID, UInt32, Data) -> Void)?
    private struct Measured { var size: CGSize; var outline: Outline?; var serial: UInt32 }
    /// Per window: its outline and the size it was measured at; the size a
    /// measurement is due for (and when), or running.
    private var outlines: [CGWindowID: Measured] = [:]
    private var due: [CGWindowID: (size: CGSize, at: Double)] = [:]
    private var measuring = Set<CGWindowID>()
    private var serial: UInt32 = 0

    init(queue: DispatchQueue, bounds: @escaping () -> CGRect, fps: @escaping () -> Int) {
        self.queue = queue; self.bounds = bounds; self.fps = fps
    }

    func start() {
        queue.async { [self] in schedule(fast: true); poll() }
    }

    func stop() { queue.async { [self] in timer?.cancel(); timer = nil } }

    /// Something may have changed: poll now and fast for a second.
    func stir() {
        queue.async { [self] in
            fastUntil = monoMs() + 1000
            if !fast { schedule(fast: true) }
            poll()
        }
    }

    /// The next WINDOWS goes out even if unchanged, after the SHAPEs it names
    /// (a resumed stream: the tab has none of them).
    func resend() {
        queue.async { [self] in
            for (id, m) in outlines { if case .mask(let png) = m.outline { onShape?(id, m.serial, png) } }
            lastJSON = Data()
            poll()
        }
    }

    func element(_ id: CGWindowID) -> AXUIElement? {
        if let e = elements[id] { return e }
        guard let w = list.first(where: { $0.id == id }) else { return nil }
        refreshAX(w.pid)
        return elements[id]
    }

    private func schedule(fast f: Bool) {
        fast = f
        timer?.cancel()
        let t = DispatchSource.makeTimerSource(queue: queue)
        let ms = f ? max(8, 1000 / max(1, min(fps(), 120))) : 100
        t.schedule(deadline: .now() + .milliseconds(ms), repeating: .milliseconds(ms), leeway: .milliseconds(2))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            self.poll()
            if self.fast && monoMs() > self.fastUntil { self.schedule(fast: false) }
        }
        t.resume()
        timer = t
    }

    private func refreshAX(_ pid: pid_t) {
        axSeen[pid] = monoMs()
        for w in AX.windows(pid) {
            elements[w.id] = w.element
            let kind: String
            switch (w.role, w.subrole) {
            case ("AXSheet", _): kind = "sheet"
            case ("AXPopover", _): kind = "popover"
            case (_, "AXSystemDialog"): kind = "modal"
            case (_, "AXDialog"): kind = w.modal ? "modal" : "panel"
            case (_, "AXFloatingWindow"): kind = "panel"
            default: kind = "normal"
            }
            kinds[w.id] = (kind, w.parent)
        }
    }

    private func poll() {
        let b = bounds()
        guard b.width > 0, let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let mine = sessionPids()
        var out: [WindowInfo] = []
        var seen = Set<CGWindowID>()
        for d in raw {
            guard let id = d[kCGWindowNumber as String] as? CGWindowID,
                  let layer = d[kCGWindowLayer as String] as? Int,
                  let bd = d[kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: bd),
                  let pid = d[kCGWindowOwnerPID as String] as? pid_t else { continue }
            let alpha = d[kCGWindowAlpha as String] as? Double ?? 1
            guard alpha > 0, f.width > 1, f.height > 1, layer >= 0, layer < 1000 else { continue } // above: the screen-recording indicator, the screen saver
            // A window belongs to the display its centre is on.
            guard b.contains(CGPoint(x: f.midX, y: f.midY)) else { continue }
            // Another regular app's window (macOS may put the Mac's on this
            // display): not the session's to show (Screen leaves its pixels out).
            if !mine.contains(pid) {
                if regular[pid] == nil { regular[pid] = NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular }
                if regular[pid]! { continue }
            }
            let owner = d[kCGWindowOwnerName as String] as? String ?? ""
            var kind: String
            var parent: CGWindowID?
            switch layer {
            case 0:
                if kinds[id] == nil, monoMs() - (axSeen[pid] ?? 0) > 250 { refreshAX(pid) }
                kind = kinds[id]?.kind ?? "normal"
                parent = kinds[id]?.parent
            case 3, 19, 102: kind = "panel"
            case 8: kind = "modal"
            case 20: continue // the Dock
            case 24, 25: kind = "menubar"
            case 101: kind = "menu"
            case 200: kind = "tooltip"
            default: kind = layer > 0 && layer < 24 ? "panel" : "tooltip"
            }
            if bundles[pid] == nil { bundles[pid] = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "" }
            seen.insert(id)
            out.append(WindowInfo(id: id, pid: pid, app: owner, bundle: bundles[pid] ?? "", title: d[kCGWindowName as String] as? String ?? "",
                                  frame: f, layer: layer, kind: kind, parent: parent, focused: false, minimized: false))
        }
        // Menus, tooltips and popovers without an AX parent: the nearest window of their app behind them.
        for i in out.indices where out[i].parent == nil && ["menu", "tooltip", "popover", "sheet"].contains(out[i].kind) {
            out[i].parent = out[(i + 1)...].first { $0.pid == out[i].pid && ["normal", "panel", "modal"].contains($0.kind) }?.id
        }
        // A panel wholly inside a bigger window of its app is a part of it (a
        // title bar's accessory: TextEdit's tab button, Simulator's device
        // button): its pixels are in that window's crop, and clicks reach it
        // there (input goes to the window under the point).
        let all = out
        out.removeAll { p in
            p.kind == "panel" && all.contains { c in
                c.id != p.id && c.pid == p.pid && ["normal", "modal"].contains(c.kind) && c.frame.contains(p.frame) && c.frame.width * c.frame.height > p.frame.width * p.frame.height
            }
        }
        if let front, let fid = AX.focusedWindow(front), let i = out.firstIndex(where: { $0.id == fid }) { out[i].focused = true }
        // The session's minimized windows: gone from the screen, still the app's.
        let pids = sessionPids()
        for w in list where !seen.contains(w.id) && pids.contains(w.pid) {
            if let e = elements[w.id], let m: Bool = AX.attr(e, kAXMinimizedAttribute), m {
                var x = w; x.minimized = true; x.focused = false
                out.append(x)
            } else {
                kinds.removeValue(forKey: w.id); elements.removeValue(forKey: w.id)
            }
        }
        list = out
        outlinesDue(out)
        let j = json(out.map { w -> [String: Any] in
            var o: [String: Any] = ["id": w.id, "pid": w.pid, "app": w.app, "bundle": w.bundle, "title": w.title,
                                    "x": w.frame.minX - b.minX, "y": w.frame.minY - b.minY, "w": w.frame.width, "h": w.frame.height,
                                    "kind": w.kind, "focused": w.focused, "minimized": w.minimized]
            if let p = w.parent { o["parent"] = p }
            switch outlines[w.id]?.outline {
            case .radius(let r): o["radius"] = r
            case .mask: o["shape"] = outlines[w.id]!.serial
            case nil: break
            }
            return o
        })
        if j != lastJSON {
            lastJSON = j
            onChange?(j)
        }
    }

    /// Outlines to measure: windows new or resized (the menu bar's are
    /// rectangles), each once its size held for 200 ms.
    private func outlinesDue(_ ws: [WindowInfo]) {
        let now = monoMs(), live = Set(ws.map(\.id))
        for id in outlines.keys where !live.contains(id) { outlines.removeValue(forKey: id) }
        for id in due.keys where !live.contains(id) { due.removeValue(forKey: id) }
        for w in ws where w.kind != "menubar" && !w.minimized {
            if outlines[w.id]?.size == w.frame.size { due.removeValue(forKey: w.id); continue }
            if due[w.id]?.size != w.frame.size { due[w.id] = (w.frame.size, now + 200) }
        }
        for (id, d) in due where d.at <= now && !measuring.contains(id) {
            measuring.insert(id)
            let sc = scale()
            Task { [weak self] in
                let o = await Outlines.measure(id, scale: sc)
                self?.queue.async { self?.measured(id, size: d.size, outline: o) }
            }
        }
    }

    private func measured(_ id: CGWindowID, size: CGSize, outline: Outline?) {
        measuring.remove(id)
        // Resized meanwhile: measured again when it settles.
        guard due[id]?.size == size else { return }
        due.removeValue(forKey: id)
        var m = outlines[id] ?? Measured(size: size, outline: nil, serial: 0)
        m.size = size
        if outline != m.outline {
            m.outline = outline
            if case .mask(let png) = outline {
                serial &+= 1
                m.serial = serial
                onShape?(id, serial, png)
            }
        }
        outlines[id] = m
        poll()
    }
}
