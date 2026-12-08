// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// One tab's session (DISPLAY.md, The session): its virtual display, stream
// 0, its windows, its apps, input and simulators. It outlives its stream by
// the grace period, so a reload resumes it.
//
// Threads: `queue` (serial) runs the session's logic, AX calls and input;
// the display is made and changed on the main thread; Screen and
// AudioCapture have queues of their own; simulator requests run on
// `simQueue` (simctl takes seconds). Records go out through `send`, which
// picks the sink (Transport.swift) and may be called from any thread.
import AppKit
@preconcurrency import ScreenCaptureKit

final class Session {
    let id: String
    let queue = DispatchQueue(label: "kwdisplay.session", qos: .userInteractive)
    private let simQueue = DispatchQueue(label: "kwdisplay.sims")
    private let lock = NSLock()
    private var control: RecordSink?
    /// A second transport for VIDEO_FRAME, TILE and AUDIO (WebTransport): set and cleared by its owner.
    var media: RecordSink? {
        get { lock.lock(); defer { lock.unlock() }; return _media }
        set {
            lock.lock(); _media = newValue; lock.unlock()
            screen?.requestKeyFrame()
        }
    }
    private var _media: RecordSink?

    private(set) var display: VirtualDisplay?
    private(set) var screen: Screen?
    private var audio: AudioCapture?
    private(set) var windows: WindowTracker!
    private let input = Input()
    private var observers: [pid_t: AXObserver] = [:]
    /// The session's apps: pid -> bundle id.
    private var apps: [pid_t: String] = [:]
    private var appsLock = NSLock()
    private var focusPid: pid_t?
    private var zoomed: [CGWindowID: CGRect] = [:]
    private var statsTimer: DispatchSourceTimer?

    var width: Int, height: Int, scale: Int, fps: Int
    /// Where new windows start cascading (HELLO's `cascade`, points from the display's top-left; under the menu bar).
    private var cascade = CGPoint(x: 20, y: 12)
    let hevc: Bool, lossless: Bool, wantsAudio: Bool
    var bitrate: Int?
    /// HELLO's `webtransport` (the tab can): WELCOME offers it, with this stream's token.
    private var wantsWT = true
    private var wtOffer: [String: Any]?
    /// When its last stream ended (monotonic ms); nil while one is attached.
    var detachedAt: Double?
    var attached: Bool { lock.lock(); defer { lock.unlock() }; return control != nil }

    static var features: [String] {
        ["apps", "sims", "clipboard", "audio", "lossless"] + (WebTransportHub.shared != nil ? ["webtransport"] : [])
    }

    init(id: String, hello h: [String: Any]) {
        self.id = id
        width = max(320, min(3840, h["width"] as? Int ?? 1920))
        height = max(240, min(2160, h["height"] as? Int ?? 1080))
        scale = (h["scale"] as? Int ?? 1) >= 2 ? 2 : 1
        fps = max(1, min(120, h["fps"] as? Int ?? 60))
        if let c = h["cascade"] as? [Double], c.count == 2 { cascade = CGPoint(x: max(0, c[0]), y: max(0, c[1])) }
        let codecs = h["codecs"] as? [String] ?? ["h264"]
        hevc = codecs.contains("hevc")
        lossless = h["lossless"] as? Bool ?? true
        wantsAudio = h["audio"] as? Bool ?? true
        if let mb = h["bitrate"] as? Double { bitrate = Int(mb * 1_000_000) }
        windows = WindowTracker(queue: queue, bounds: { [weak self] in self?.bounds ?? .zero }, fps: { [weak self] in self?.fps ?? 60 })
        windows.sessionPids = { [weak self] in self?.pids ?? [] }
        windows.onChange = { [weak self] j in self?.send(record(.windows, j), .control) }
        windows.scale = { [weak self] in self?.scale ?? 1 }
        windows.onShape = { [weak self] id, serial, png in
            var b = Bytes(capacity: png.count + 8)
            b.u32(id)
            b.u32(serial)
            b.bytes(png)
            self?.send(record(.shape, b.data), .control)
        }
        input.origin = { [weak self] in self?.bounds.origin ?? .zero }
        input.hit = { [weak self] p in self?.hit(p) }
        input.focus = { [weak self] in self?.keyFocus() }
        input.onFocus = { [weak self] pid in self?.focusPid = pid }
        input.onStir = { [weak self] in self?.windows.stir() }
    }

    /// Global points of the display (read from any thread: the window server answers).
    var bounds: CGRect { display.map { CGDisplayBounds($0.id) } ?? .zero }
    var pids: Set<pid_t> { appsLock.lock(); defer { appsLock.unlock() }; return Set(apps.keys) }

    // MARK: life

    /// Makes the display and starts everything; on the main thread.
    func create() -> Bool {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let d = VirtualDisplay(width: width, height: height, scale: scale, fps: fps) else { return false }
        display = d
        let s = Screen(displayID: d.id)
        s.send = { [weak self] r, c in self?.send(r, c) ?? false }
        s.backlog = { [weak self] in self?.backlog ?? 0 }
        s.windowRects = { [weak self] in self?.windowPixelRects() ?? ([], nil) }
        s.sessionPids = { [weak self] in self?.pids ?? [] }
        screen = s
        audio = AudioCapture(displayID: d.id)
        audio?.send = { [weak self] p in _ = self?.send(record(.audio, p), .audio) }
        windows.start()
        return true
    }

    func attach(_ c: RecordSink, resumed: Bool, webtransport: Bool) {
        lock.lock()
        let old = control
        control = c
        lock.unlock()
        if let old, old !== c { old.close() }
        detachedAt = nil
        wantsWT = webtransport
        media = nil
        wtOffer = wantsWT ? WebTransportHub.shared?.issue(self) : nil
        welcome(resumed: resumed)
        startCapture()
        windows.resend()
        Clipboard.shared.resend(to: self)
        Cursor.shared.resend(to: self)
        queue.async { [self] in
            let s = DispatchSource.makeTimerSource(queue: queue)
            s.schedule(deadline: .now() + 10, repeating: 10)
            s.setEventHandler { [weak self] in if let st = self?.screen?.stats { log("session \(self?.id ?? ""): \(st.line(seconds: 10))") } }
            s.resume()
            statsTimer?.cancel()
            statsTimer = s
        }
    }

    /// The stream ended: capture stops until a stream resumes the session.
    func detach(_ c: RecordSink) {
        lock.lock()
        guard control === c else { lock.unlock(); return }
        control = nil
        lock.unlock()
        detachedAt = monoMs()
        WebTransportHub.shared?.revoke(self)
        media = nil
        wtOffer = nil
        queue.async { [self] in statsTimer?.cancel(); statsTimer = nil }
        Task { await screen?.stop(); await audio?.stop() }
        if let s = screen?.stats { log("session \(id) detached: \(s.line(seconds: 10))") }
    }

    /// No stream within the grace: the apps quit (killed after 10 s), then the display goes.
    func end(done: @escaping () -> Void) {
        log("session \(id) ends")
        WebTransportHub.shared?.revoke(self)
        windows.stop()
        Task { await screen?.stop(); await audio?.stop() }
        let running = pids.compactMap { NSRunningApplication(processIdentifier: $0) }
        for a in running { a.terminate() }
        queue.async { [self] in
            for (pid, o) in observers { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode); _ = pid }
            observers.removeAll()
            let deadline = monoMs() + 10_000
            while monoMs() < deadline && running.contains(where: { !$0.isTerminated }) { usleep(100_000) }
            for a in running where !a.isTerminated { a.forceTerminate() }
            DispatchQueue.main.async { [self] in
                display = nil
                screen = nil
                done()
            }
        }
    }

    private func welcome(resumed: Bool) {
        var w: [String: Any] = ["version": 1, "session": id, "resumed": resumed, "grace": Manager.shared.grace,
                                "display": ["id": display?.id ?? 0, "width": width, "height": height, "scale": scale, "fps": fps],
                                "features": Self.features]
        if let o = wtOffer { w["webtransport"] = o }
        send(record(.welcome, json(w)), .control)
    }

    private func startCapture() {
        guard let s = screen else { return }
        let (w, h, sc, f, hv, ll, br) = (width, height, scale, fps, hevc, lossless, bitrate)
        Task {
            // A new display reaches ScreenCaptureKit's list a moment later.
            for attempt in 0..<20 {
                do {
                    try await s.start(pointsWidth: w, pointsHeight: h, scale: sc, fps: f, hevc: hv, lossless: ll, bitrate: br)
                    return
                } catch {
                    if attempt == 19 { log("capture: \(error)"); send(record(.error, json(["message": "capture: \(error)"])), .control) }
                    try? await Task.sleep(nanoseconds: 150_000_000)
                }
            }
        }
        if wantsAudio { Task { await audio?.update(pids: pids) } }
    }

    // MARK: records

    /// The backlog of the transport video goes on.
    private var backlog: Int {
        lock.lock(); let c = control, m = _media; lock.unlock()
        return m?.backlog ?? c?.backlog ?? 0
    }

    /// One record out: media classes to `media` when set. A media record it
    /// refuses (back-pressure) is dropped, not moved to the stream: Screen
    /// then makes the next frame a key frame, a tile stays due. Audio alone
    /// falls back (a packet over the datagram limit).
    @discardableResult
    func send(_ r: Data, _ cls: RecordClass) -> Bool {
        lock.lock()
        let c = control, m = _media
        lock.unlock()
        switch cls {
        case .control: break
        case .audio: if let m, m.send(r, cls) { return true }
        case .video, .tile: if let m { return m.send(r, cls) }
        }
        return c?.send(r, cls) ?? false
    }

    private func error(_ msg: String) { send(record(.error, json(["message": msg])), .control) }

    /// A record from the tab, from any transport and thread.
    func receive(_ type: UInt8, _ p: Data) {
        guard let t = In(rawValue: type) else { return }
        switch t {
        case .hello: return
        case .ping:
            // On the reader's thread: the round trip measures the link, not the queue.
            var r = Reader(p)
            guard let sent = try? r.f64() else { return }
            var b = Bytes(); b.f64(sent); b.f64(wallMs())
            send(record(.pong, b.data), .control)
        case .input:
            queue.async { [self] in input.handle(p) }
        case .keyframe:
            var r = Reader(p)
            guard let s = try? r.u32() else { return }
            if s == 0 { screen?.requestKeyFrame() }
        case .appsGet:
            DispatchQueue.global(qos: .userInitiated).async { [self] in send(record(.apps, json(AppCatalog.list())), .control) }
        case .launch:
            guard let j = parseJSON(p) else { return error("LAUNCH: bad JSON") }
            queue.async { [self] in launch(j) }
        case .windowOp:
            queue.async { [self] in windowOp(p) }
        case .quitApp:
            var r = Reader(p)
            guard let pid = try? r.u32() else { return }
            queue.async { [self] in
                let p = pid_t(pid)
                guard pids.contains(p) || windows.list.contains(where: { $0.pid == p }) else { return error("QUIT_APP: \(pid) is not this session's") }
                NSRunningApplication(processIdentifier: p)?.terminate()
            }
        case .clipboard:
            guard let j = parseJSON(p) else { return }
            DispatchQueue.main.async { Clipboard.shared.write(j) }
        case .displaySet:
            guard let j = parseJSON(p) else { return }
            DispatchQueue.main.async { [self] in displaySet(j) }
        case .simsGet:
            simQueue.async { [self] in send(record(.sims, Sims.list()), .control) }
        case .simOpen:
            guard let j = parseJSON(p), let udid = j["udid"] as? String else { return error("SIM_OPEN: no udid") }
            simQueue.async { [self] in simOpen(id: j["id"] ?? NSNull(), udid: udid) }
        case .drop: error("DROP: not supported by this kwdisplay")
        case .audioIn: error("AUDIO_IN: not supported by this kwdisplay (no microphone device)")
        case .cameraIn: error("CAMERA_IN: not supported by this kwdisplay (no camera extension)")
        }
    }

    private func displaySet(_ j: [String: Any]) {
        let w = max(320, min(3840, j["width"] as? Int ?? width)), h = max(240, min(2160, j["height"] as? Int ?? height))
        let sc = j["scale"].map { ($0 as? Int ?? 1) >= 2 ? 2 : 1 } ?? scale
        let f = max(1, min(120, j["fps"] as? Int ?? fps))
        if let mb = j["bitrate"] as? Double { bitrate = Int(mb * 1_000_000) }
        if (w, h, sc, f) != (width, height, scale, fps) {
            guard display?.apply(width: w, height: h, scale: sc, fps: f) == true else { return error("DISPLAY_SET: the display refused \(w)x\(h)@\(sc)x \(f) Hz") }
            width = w; height = h; scale = sc; fps = f
            welcome(resumed: true)
            startCapture()
            windows.stir()
            queue.async { [self] in for pid in pids { herd(pid) } }
        } else {
            if let b = bitrate { screen?.setBitrate(b) }
            welcome(resumed: true)
        }
    }

    // MARK: windows and input

    private func hit(_ p: CGPoint) -> Input.Target? {
        let g = CGPoint(x: bounds.minX + p.x, y: bounds.minY + p.y)
        guard let w = windows.list.first(where: { !$0.minimized && $0.frame.contains(g) }) else { return nil }
        // The menu bar is the window server's: clicks there go to the session's focused app.
        if w.kind == "menubar" { return keyFocus().map { Input.Target(pid: $0, window: w.id) } }
        return Input.Target(pid: w.pid, window: w.id)
    }

    private func keyFocus() -> pid_t? {
        if let f = focusPid, NSRunningApplication(processIdentifier: f) != nil { return f }
        return windows.list.first(where: { $0.focused })?.pid ?? windows.list.first(where: { $0.kind == "normal" })?.pid
    }

    private func windowPixelRects() -> ([Rect], Rect?) {
        let b = bounds, k = Double(screen?.pixelWidth ?? 0) / max(1, b.width)
        func px(_ f: CGRect) -> Rect {
            Rect(x: Int((f.minX - b.minX) * k), y: Int((f.minY - b.minY) * k), w: Int((f.width * k).rounded(.up)), h: Int((f.height * k).rounded(.up)))
        }
        let ws = windows.snapshot.filter { !$0.minimized }
        return (ws.map { px($0.frame) }, ws.first(where: { $0.focused }).map { px($0.frame) })
    }

    private func windowOp(_ p: Data) {
        var r = Reader(p)
        guard let id = try? r.u32(), let op = try? r.u8() else { return }
        guard let w = windows.list.first(where: { $0.id == id }), let e = windows.element(id) else { return error("WINDOW_OP: no window \(id)") }
        let b = bounds
        switch op {
        case 1:
            AX.activate(w.pid)
            AXUIElementPerformAction(e, kAXRaiseAction as CFString)
            AX.set(e, kAXMainAttribute, true)
            focusPid = w.pid
        case 2: if !AX.press(e, button: kAXCloseButtonAttribute) { error("WINDOW_OP: window \(id) has no close button") }
        case 3: AX.set(e, kAXMinimizedAttribute, true)
        case 4:
            guard let x = try? r.f32(), let y = try? r.f32(), let ww = try? r.f32(), let hh = try? r.f32() else { return }
            AX.setPosition(e, CGPoint(x: b.minX + Double(x), y: b.minY + Double(y)))
            if ww > 0 && hh > 0 { AX.setSize(e, CGSize(width: Double(ww), height: Double(hh))) }
        case 5:
            // Zoom as the title bar's double click does: fill the display below the menu bar, and back.
            if let old = zoomed.removeValue(forKey: id) {
                AX.setPosition(e, old.origin); AX.setSize(e, old.size)
            } else {
                zoomed[id] = w.frame
                let top = menubarHeight()
                AX.setPosition(e, CGPoint(x: b.minX, y: b.minY + top))
                AX.setSize(e, CGSize(width: b.width, height: b.height - top))
            }
        case 6: AX.set(e, kAXMinimizedAttribute, false)
        default: return error("WINDOW_OP: unknown op \(op)")
        }
        windows.stir()
    }

    private func menubarHeight() -> Double {
        Double(windows.list.first(where: { $0.kind == "menubar" && $0.layer == 24 })?.frame.height ?? 30)
    }

    // MARK: apps

    /// SIM_OPEN: Simulator opened with the device (it boots it), answered at
    /// once; when Simulator already runs, the device is booted (Simulator
    /// opens its window) and Simulator adopted (again), so that the new
    /// window comes over. On simQueue.
    private func simOpen(id: Any, udid: String) {
        guard Sims.devices().contains(where: { $0.udid == udid }) else {
            send(record(.launched, json(["id": id, "error": "no such simulator"])), .control)
            return
        }
        // Running (here or elsewhere: launch arguments reach no running app):
        // the booted device gets its window.
        if let a = NSRunningApplication.runningApplications(withBundleIdentifier: Sims.app).first(where: { !$0.isTerminated }) {
            if let e = Sims.boot(udid) { send(record(.launched, json(["id": id, "error": e])), .control); return }
            queue.async { [self] in
                if pids.contains(a.processIdentifier) { adopt(a.processIdentifier, bundle: Sims.app) }
                launch(["id": id, "app": Sims.app, "join": true])
            }
        } else {
            queue.async { [self] in launch(["id": id, "app": Sims.app, "args": ["-CurrentDeviceUDID", udid], "join": true]) }
        }
    }

    private func launch(_ j: [String: Any]) {
        let lid = j["id"] ?? NSNull()
        func fail(_ m: String) { send(record(.launched, json(["id": lid, "error": m])), .control) }
        guard let name = j["app"] as? String, let url = AppCatalog.url(name), let bundle = Bundle(url: url)?.bundleIdentifier else { return fail("no such app") }
        let urls = (j["urls"] as? [String] ?? []).compactMap { URL(string: $0) }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter { !$0.isTerminated }
        if let a = running.first {
            if !pids.contains(a.processIdentifier) {
                guard j["join"] as? Bool == true else { return fail("running elsewhere") }
                adopt(a.processIdentifier, bundle: bundle)
            }
            if !urls.isEmpty { NSWorkspace.shared.open(urls, withApplicationAt: url, configuration: NSWorkspace.OpenConfiguration()) }
            AX.activate(a.processIdentifier)
            focusPid = a.processIdentifier
            send(record(.launched, json(["id": lid, "pid": a.processIdentifier, "bundle": bundle])), .control)
            return
        }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.createsNewApplicationInstance = false
        cfg.arguments = j["args"] as? [String] ?? []
        cfg.activates = true
        cfg.addsToRecentItems = false
        let done: (NSRunningApplication?, Error?) -> Void = { [weak self] a, e in
            guard let self else { return }
            self.queue.async {
                guard let a else { return fail(e?.localizedDescription ?? "launch failed") }
                self.adopt(a.processIdentifier, bundle: bundle)
                self.focusPid = a.processIdentifier
                self.send(record(.launched, json(["id": lid, "pid": a.processIdentifier, "bundle": bundle])), .control)
            }
        }
        if urls.isEmpty { NSWorkspace.shared.openApplication(at: url, configuration: cfg, completionHandler: done) }
        else { NSWorkspace.shared.open(urls, withApplicationAt: url, configuration: cfg, completionHandler: done) }
    }

    /// The app is the session's: its windows come to the display (now, as they
    /// open, and for 15 s of polling for those AX tells late), its sound to AUDIO.
    private func adopt(_ pid: pid_t, bundle: String) {
        appsLock.lock(); apps[pid] = bundle; appsLock.unlock()
        screen?.appsChanged()
        observe(pid)
        let until = monoMs() + 15_000
        func tick() {
            guard monoMs() < until, pids.contains(pid) else { return }
            herd(pid)
            queue.asyncAfter(deadline: .now() + 0.15) { tick() }
        }
        tick()
        if wantsAudio && attached { Task { await audio?.update(pids: pids) } }
        windows.stir()
    }

    /// Moves the app's windows that are off the display onto it, cascaded below the menu bar.
    private func herd(_ pid: pid_t) {
        let b = bounds
        guard b.width > 0 else { return }
        var k = 0
        for w in AX.windows(pid) where w.parent == nil && w.role == "AXWindow" {
            guard let f = AX.frame(w.element), !b.contains(CGPoint(x: f.midX, y: f.midY)) else { continue }
            if let m: Bool = AX.attr(w.element, kAXMinimizedAttribute), m { continue }
            let top = menubarHeight()
            let size = CGSize(width: min(f.width, b.width - 40), height: min(f.height, b.height - top - 40))
            if size != f.size { AX.setSize(w.element, size) }
            AX.setPosition(w.element, CGPoint(x: b.minX + cascade.x + Double(24 * k), y: b.minY + top + cascade.y + Double(24 * k)))
            k += 1
        }
        if k > 0 { windows.stir() }
    }

    private func observe(_ pid: pid_t) {
        guard observers[pid] == nil else { return }
        var o: AXObserver?
        let cb: AXObserverCallback = { _, _, note, ctx in
            guard let ctx else { return }
            let s = Unmanaged<Session>.fromOpaque(ctx).takeUnretainedValue()
            let n = note as String
            s.windows.stir()
            if n == kAXWindowCreatedNotification as String {
                s.queue.async { for p in s.pids { s.herd(p) } }
            }
        }
        guard AXObserverCreate(pid, cb, &o) == .success, let o else { return }
        let app = AX.app(pid)
        let ctx = Unmanaged.passUnretained(self).toOpaque()
        for n in [kAXWindowCreatedNotification, kAXWindowMovedNotification, kAXWindowResizedNotification, kAXUIElementDestroyedNotification,
                  kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification, kAXTitleChangedNotification,
                  kAXWindowMiniaturizedNotification, kAXWindowDeminiaturizedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification,
                  kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification] {
            AXObserverAddNotification(o, app, n as CFString, ctx)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode)
        observers[pid] = o
    }

    /// NSWorkspace says an app ended (any thread).
    func appExited(_ pid: pid_t) {
        appsLock.lock(); let b = apps.removeValue(forKey: pid); appsLock.unlock()
        screen?.appsChanged()
        guard let b else { return }
        queue.async { [self] in
            if let o = observers.removeValue(forKey: pid) { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode) }
            if focusPid == pid { focusPid = nil }
        }
        send(record(.appExit, json(["pid": pid, "bundle": b])), .control)
        if wantsAudio && attached { Task { await audio?.update(pids: pids) } }
        windows.stir()
    }
}
