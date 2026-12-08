// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WebTransport for a session's media (DISPLAY.md, WebTransport) over kwwt
// (node/macos/kwwt). One server for kwdisplay's life; each attached stream
// gets a fresh random token in its WELCOME; a WebTransport session that
// sends it becomes that session's `media` sink: VIDEO_FRAME (priority 0) and
// TILE (-1) on a unidirectional stream each, AUDIO as datagrams. INPUT
// comes back on datagrams and the bidirectional stream. The DISPLAY stream
// ending (or a new one attaching) revokes the token and closes the session.
// kwwt's handlers run on its threads: they only look up and hand over.
import Foundation
import KWWT

final class WebTransportHub {
    static var shared: WebTransportHub?
    /// WELCOME's `path` (the URL's, without its slash).
    static let path = "kwdisplay"

    private let wt: KWWebTransport
    private let lock = NSLock()
    private var tokens: [Data: Session] = [:]
    private var sinks: [UInt64: WTSink] = [:]

    var port: UInt16 { wt.port }

    init(port: UInt16) throws {
        // The handlers need the hub; it exists only after the server does.
        final class Ref: @unchecked Sendable { weak var hub: WebTransportHub? }
        let ref = Ref()
        wt = try KWWebTransport(port: port, path: "/" + Self.path, handlers: .init(
            session: { id, token in ref.hub?.bind(id, token) ?? false },
            streamRecord: { id, r in ref.hub?.incoming(id, r) },
            datagram: { id, r in ref.hub?.incoming(id, r) },
            closed: { id, _ in ref.hub?.closed(id) }))
        ref.hub = self
    }

    func stop() { wt.stop() }

    /// A new token for the session's stream (the old one and its WebTransport session go).
    func issue(_ s: Session) -> [String: Any] {
        revoke(s)
        var raw = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, raw.count, &raw)
        let token = raw.map { String(format: "%02x", $0) }.joined()
        lock.lock(); tokens[Data(token.utf8)] = s; lock.unlock()
        return ["port": Int(wt.port), "path": Self.path, "token": token, "certificateHashes": [wt.certificateHash]]
    }

    /// The session's stream ended: its token stops working and its WebTransport session closes.
    func revoke(_ s: Session) {
        lock.lock()
        for (k, v) in tokens where v === s { tokens.removeValue(forKey: k) }
        let ids = sinks.filter { $0.value.session === s }.map(\.key)
        lock.unlock()
        for id in ids { wt.close(id) }
    }

    private func bind(_ id: UInt64, _ token: Data) -> Bool {
        lock.lock()
        guard let s = tokens[token] else { lock.unlock(); log("webtransport: session \(id) refused (unknown token)"); return false }
        // One WebTransport session per stream: a second connection replaces the first.
        let old = sinks.filter { $0.value.session === s }.map(\.key)
        let sink = WTSink(wt: wt, id: id, session: s)
        sinks[id] = sink
        lock.unlock()
        for o in old { wt.close(o) }
        log("webtransport: session \(id) bound to \(s.id)")
        s.media = sink
        return true
    }

    /// INPUT only: everything else belongs on the DISPLAY stream.
    private func incoming(_ id: UInt64, _ r: Data) {
        lock.lock(); let s = sinks[id]?.session; lock.unlock()
        guard let s, r.count >= 5 else { return }
        let b = r.startIndex
        let len = Int(r[b]) | Int(r[b + 1]) << 8 | Int(r[b + 2]) << 16 | Int(r[b + 3]) << 24
        guard len >= 1, len == r.count - 4, r[b + 4] == In.input.rawValue else { return }
        s.receive(In.input.rawValue, r.subdata(in: b + 5..<r.endIndex))
    }

    private func closed(_ id: UInt64) {
        lock.lock(); let sink = sinks.removeValue(forKey: id); lock.unlock()
        guard let sink else { return }
        log("webtransport: session \(id) closed")
        if sink.session?.media === sink { sink.session?.media = nil }
    }
}

/// A session's media classes on one WebTransport session (Transport.swift).
final class WTSink: RecordSink {
    private let wt: KWWebTransport
    let id: UInt64
    weak var session: Session?

    init(wt: KWWebTransport, id: UInt64, session: Session) { self.wt = wt; self.id = id; self.session = session }

    /// False: not taken (kwwt's back-pressure, or the session is gone); the caller drops the record.
    func send(_ record: Data, _ cls: RecordClass) -> Bool {
        do {
            switch cls {
            case .video: try wt.sendUni(id, record, priority: 0)
            case .tile: try wt.sendUni(id, record, priority: -1)
            case .audio: try wt.sendDatagram(id, record)
            case .control: return false
            }
            return true
        } catch {
            return false
        }
    }

    /// Uni-stream bytes not yet acknowledged: Screen skips frames before kwwt refuses them.
    var backlog: Int { Int(wt.stats(id)?.pending_uni ?? 0) }

    func close() { wt.close(id) }
}
