// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

// Swift face of kwwt (include/kwwt.h). Handlers run on kwwt's threads,
// like the C callbacks: keep them short, hand work to your own queue.

import CKWWT
import Foundation

public final class KWWebTransport: @unchecked Sendable {
    public enum CloseReason: Int32, Sendable {
        case local = 0, peer = 1, timeout = 2, error = 3
    }

    public enum Failure: Error, Equatable {
        case start(String)
        case noSession        // ENOENT: unknown or closed session
        case wouldBlock       // EAGAIN: back-pressure, nothing queued
        case tooLarge         // EMSGSIZE: datagram over maxDatagram(session)
        case unsupported      // EOPNOTSUPP: the tab takes no datagrams
        case notConnected     // ENOTCONN, or the server stopped
        case errno(Int32)
    }

    public struct Handlers: Sendable {
        /// The token the tab sent; return true to accept the session.
        public var session: @Sendable (_ session: UInt64, _ token: Data) -> Bool
        /// One whole record from the bidirectional stream, its u32 length included.
        public var streamRecord: @Sendable (_ session: UInt64, _ record: Data) -> Void
        /// One datagram (one record).
        public var datagram: @Sendable (_ session: UInt64, _ data: Data) -> Void
        /// Once per accepted session, last.
        public var closed: @Sendable (_ session: UInt64, _ reason: CloseReason) -> Void

        public init(
            session: @escaping @Sendable (UInt64, Data) -> Bool,
            streamRecord: @escaping @Sendable (UInt64, Data) -> Void,
            datagram: @escaping @Sendable (UInt64, Data) -> Void,
            closed: @escaping @Sendable (UInt64, CloseReason) -> Void
        ) {
            self.session = session
            self.streamRecord = streamRecord
            self.datagram = datagram
            self.closed = closed
        }
    }

    private final class Box {
        let handlers: Handlers
        init(_ handlers: Handlers) { self.handlers = handlers }
    }

    /// The UDP port bound (useful with port 0).
    public let port: UInt16
    /// Base64 of the certificate's SHA-256: WELCOME's certificateHashes.
    public let certificateHash: String

    // Sends hold the read lock while they use `server`; stop() takes the
    // write lock only to clear it, then stops outside the lock, so handlers
    // called from kwwt_server_stop may still call (and get notConnected).
    private var server: OpaquePointer?
    private let lock = UnsafeMutablePointer<pthread_rwlock_t>.allocate(capacity: 1)
    private let box: Unmanaged<Box>

    public init(port: UInt16 = 0, path: String = "/kwdisplay", handlers: Handlers) throws {
        pthread_rwlock_init(lock, nil)
        box = Unmanaged.passRetained(Box(handlers))
        let callbacks = kwwt_callbacks(
            on_session: { ctx, id, token, n in
                let h = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue().handlers
                return h.session(id, token.map { Data(bytes: $0, count: n) } ?? Data())
            },
            on_stream_data: { ctx, id, data, n in
                let h = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue().handlers
                h.streamRecord(id, Data(bytes: data!, count: n))
            },
            on_datagram: { ctx, id, data, n in
                let h = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue().handlers
                h.datagram(id, Data(bytes: data!, count: n))
            },
            on_closed: { ctx, id, reason in
                let h = Unmanaged<Box>.fromOpaque(ctx!).takeUnretainedValue().handlers
                h.closed(id, CloseReason(rawValue: reason) ?? .error)
            }
        )
        var hash = [CChar](repeating: 0, count: 64)
        guard let s = kwwt_server_start(port, path, callbacks, box.toOpaque(), &hash) else {
            let message = String(cString: kwwt_last_error())
            box.release()
            pthread_rwlock_destroy(lock)
            lock.deallocate()
            throw Failure.start(message)
        }
        server = s
        self.port = kwwt_server_port(s)
        certificateHash = String(decoding: hash.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }

    deinit {
        stop()
        box.release()
        pthread_rwlock_destroy(lock)
        lock.deallocate()
    }

    /// Closes every session (each gets `closed(.local)`) and the server.
    /// No handler runs after it returns. Never call it from a handler.
    public func stop() {
        pthread_rwlock_wrlock(lock)
        let s = server
        server = nil
        pthread_rwlock_unlock(lock)
        if let s { kwwt_server_stop(s) }
    }

    private func with<T>(_ body: (OpaquePointer) -> T) -> T? {
        pthread_rwlock_rdlock(lock)
        defer { pthread_rwlock_unlock(lock) }
        return server.map(body)
    }

    private static func check(_ r: Int32?) throws {
        switch r {
        case 0: return
        case nil: throw Failure.notConnected
        case -ENOENT: throw Failure.noSession
        case -EAGAIN: throw Failure.wouldBlock
        case -EMSGSIZE: throw Failure.tooLarge
        case -EOPNOTSUPP: throw Failure.unsupported
        case -ENOTCONN: throw Failure.notConnected
        case let r?: throw Failure.errno(-r)
        }
    }

    /// Bytes unacknowledged on uni streams past which sendUni throws
    /// wouldBlock (default 2 MiB): about bitrate x the latency to tolerate.
    public func setUniLimit(_ bytes: Int) {
        _ = with { kwwt_set_uni_limit($0, bytes) }
    }

    /// One record on a unidirectional stream of its own (VIDEO_FRAME: 0,
    /// TILE: -1). Throws wouldBlock past the uni limit: drop the frame and
    /// send a key frame next.
    public func sendUni(_ session: UInt64, _ record: Data, priority: Int32 = 0) throws {
        try Self.check(with { s in
            record.withUnsafeBytes { kwwt_send_uni(s, session, $0.bindMemory(to: UInt8.self).baseAddress, $0.count, priority) }
        })
    }

    /// One record as a datagram (AUDIO).
    public func sendDatagram(_ session: UInt64, _ record: Data) throws {
        try Self.check(with { s in
            record.withUnsafeBytes { kwwt_send_datagram(s, session, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
        })
    }

    /// Bytes on the bidirectional stream (ordered).
    public func sendStream(_ session: UInt64, _ data: Data) throws {
        try Self.check(with { s in
            data.withUnsafeBytes { kwwt_send_stream(s, session, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
        })
    }

    /// The largest datagram sendDatagram takes now; 0 if no such session.
    public func maxDatagram(_ session: UInt64) -> Int {
        with { kwwt_max_datagram($0, session) } ?? 0
    }

    public func close(_ session: UInt64) {
        _ = with { kwwt_close_session($0, session) }
    }

    public func stats(_ session: UInt64) -> kwwt_stats? {
        with { s -> kwwt_stats? in
            var st = kwwt_stats()
            return kwwt_get_stats(s, session, &st) == 0 ? st : nil
        } ?? nil
    }
}
