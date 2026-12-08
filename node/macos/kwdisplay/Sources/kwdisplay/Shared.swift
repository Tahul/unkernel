// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the Mac has once for all sessions: the pointer's shape (CURSOR), the
// pasteboard (CLIPBOARD), and the session table with its grace timers.
// Cursor and Clipboard poll on the main thread (AppKit's objects) and send
// to every attached session; Manager's table is used from the main thread.
import AppKit

/// CURSOR: NSCursor.currentSystem, polled at 60 Hz; sent when its image or hot spot changes.
final class Cursor {
    static let shared = Cursor()
    private var last: Data?
    private var lastHash = 0

    func start() {
        Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in self?.poll() }
    }

    private func poll() {
        guard let c = NSCursor.currentSystem else { return }
        let img = c.image
        guard let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return }
        // Cheap identity: the bitmap's bytes and the hot spot.
        var h = Hasher()
        h.combine(cg.width); h.combine(c.hotSpot.x); h.combine(c.hotSpot.y)
        if let d = cg.dataProvider?.data { h.combine(bytes: UnsafeRawBufferPointer(start: CFDataGetBytePtr(d), count: CFDataGetLength(d))) }
        let hash = h.finalize()
        guard hash != lastHash else { return }
        lastHash = hash
        let scale = max(1, Int((Double(cg.width) / max(1, img.size.width)).rounded()))
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        var b = Bytes(capacity: png.count + 8)
        b.u8(1)
        b.u16(UInt16(max(0, c.hotSpot.x))); b.u16(UInt16(max(0, c.hotSpot.y)))
        b.u8(UInt8(scale))
        b.bytes(png)
        last = record(.cursor, b.data)
        for s in Manager.shared.attachedSessions { s.send(last!, .control) }
    }

    func resend(to s: Session) { DispatchQueue.main.async { [self] in if let l = last { s.send(l, .control) } } }
}

/// CLIPBOARD: the general pasteboard's changeCount, polled at 4 Hz.
final class Clipboard {
    static let shared = Clipboard()
    private var count = NSPasteboard.general.changeCount
    private var last: Data?

    func start() {
        Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in self?.poll() }
    }

    private func poll() {
        let pb = NSPasteboard.general
        guard pb.changeCount != count else { return }
        count = pb.changeCount
        var items: [[String: String]] = []
        if let s = pb.string(forType: .string) { items.append(["type": "text/plain", "data": s]) }
        if let h = pb.string(forType: .html) { items.append(["type": "text/html", "data": h]) }
        if let p = pb.data(forType: .png) { items.append(["type": "image/png", "data": p.base64EncodedString()]) }
        else if let t = pb.data(forType: .tiff), let r = NSBitmapImageRep(data: t), let p = r.representation(using: .png, properties: [:]) {
            items.append(["type": "image/png", "data": p.base64EncodedString()])
        }
        guard !items.isEmpty else { return }
        last = record(.clipboard, json(["items": items]))
        for s in Manager.shared.attachedSessions { s.send(last!, .control) }
    }

    /// The tab's clipboard became this: the pasteboard too (not echoed back).
    func write(_ j: [String: Any]) {
        guard let items = j["items"] as? [[String: Any]], !items.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        for i in items {
            guard let t = i["type"] as? String, let d = i["data"] as? String else { continue }
            switch t {
            case "text/plain": pb.setString(d, forType: .string)
            case "text/html": pb.setString(d, forType: .html)
            case "image/png": if let p = Data(base64Encoded: d) { pb.setData(p, forType: .png) }
            default: break
            }
        }
        count = pb.changeCount
    }

    func resend(to s: Session) { DispatchQueue.main.async { [self] in if let l = last { s.send(l, .control) } } }
}

/// The sessions by id; a stream's first record (HELLO) finds or makes one.
final class Manager {
    static let shared = Manager()
    var grace = 300
    private var sessions: [String: Session] = [:]
    private let lock = NSLock()

    var attachedSessions: [Session] { lock.lock(); defer { lock.unlock() }; return sessions.values.filter(\.attached) }

    func start() {
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: nil) { [weak self] n in
            guard let a = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            for s in self?.all ?? [] { s.appExited(a.processIdentifier) }
        }
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.expire() }
    }

    private var all: [Session] { lock.lock(); defer { lock.unlock() }; return Array(sessions.values) }

    /// A new stream: records until HELLO are dropped; then it is the session's.
    func accept(_ c: Connection) {
        var session: Session?
        c.onRecord = { [weak self] type, payload in
            if let s = session { s.receive(type, payload); return }
            // Before HELLO, the lists alone (DISPLAY.md: a tab's menus list a
            // Mac's apps without a session, so without a virtual display).
            if type == In.appsGet.rawValue {
                DispatchQueue.global(qos: .userInitiated).async { c.send(record(.apps, json(AppCatalog.list())), .control) }
                return
            }
            if type == In.simsGet.rawValue {
                DispatchQueue.global(qos: .userInitiated).async { c.send(record(.sims, Sims.list()), .control) }
                return
            }
            guard type == In.hello.rawValue else { return }
            guard let h = parseJSON(payload), (h["version"] as? Int ?? 1) == 1 else {
                c.send(record(.error, json(["message": "HELLO: version 1 expected"])), .control)
                c.close()
                return
            }
            let id = (h["session"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
            session = DispatchQueue.main.sync { self?.attach(c, id: id, hello: h) }
            if session == nil {
                c.send(record(.error, json(["message": "no virtual display could be made"])), .control)
                c.close()
            }
        }
        c.onClose = { session?.detach(c) }
        c.onWritten = { [weak c] ms in _ = c; session?.latency(ms) }
        c.start()
    }

    private func attach(_ c: Connection, id: String, hello: [String: Any]) -> Session? {
        lock.lock()
        let existing = sessions[id]
        lock.unlock()
        if let s = existing {
            log("session \(id) resumed")
            s.attach(c, resumed: true, webtransport: hello["webtransport"] as? Bool ?? true)
            // A resumed tab of another size: the display follows.
            var set: [String: Any] = [:]
            for k in ["width", "height", "scale", "fps"] { if let v = hello[k] { set[k] = v } }
            if (set["width"] as? Int, set["height"] as? Int, set["scale"] as? Int) != (s.width, s.height, s.scale) {
                s.receive(In.displaySet.rawValue, json(set))
            }
            return s
        }
        let s = Session(id: id, hello: hello)
        guard s.create() else { return nil }
        lock.lock(); sessions[id] = s; lock.unlock()
        log("session \(id) created: \(s.width)x\(s.height) at \(s.scale)x, \(s.fps) Hz, display \(s.display?.id ?? 0)")
        s.attach(c, resumed: false, webtransport: hello["webtransport"] as? Bool ?? true)
        return s
    }

    private func expire() {
        let now = monoMs()
        for s in all where !s.attached {
            guard let t = s.detachedAt, now - t > Double(grace) * 1000 else { continue }
            s.detachedAt = nil
            lock.lock(); sessions.removeValue(forKey: s.id); lock.unlock()
            s.end {}
        }
    }

    /// kwdisplay is quitting: every session ends now.
    func endAll(done: @escaping () -> Void) {
        let ss = all
        lock.lock(); sessions.removeAll(); lock.unlock()
        guard !ss.isEmpty else { return done() }
        var left = ss.count
        for s in ss { s.end { left -= 1; if left == 0 { done() } } }
    }
}

extension Session {
    /// A stream-0 VIDEO_FRAME's captured-to-written time on its transport.
    func latency(_ ms: Double) { screen?.stats.latency.add(ms) }
}
