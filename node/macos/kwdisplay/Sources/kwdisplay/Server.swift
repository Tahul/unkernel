// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The unix socket kwnode relays DISPLAY streams to (one connection, one
// stream). Threads: one accepting; per connection one reader (blocking
// reads, records handed to the session) and one writer (blocking writes of
// the queued records). `send` only enqueues, from any thread.
import Foundation

final class Server {
    let path: String
    private var fd: Int32 = -1

    init(path: String) { self.path = path }

    func start(onConnection: @escaping (Connection) -> Void) throws {
        let dir = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        chmod(dir, 0o700)
        unlink(path)
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { throw POSIXError(.ENAMETOOLONG) }
        withUnsafeMutableBytes(of: &addr.sun_path) { p in
            p.copyBytes(from: bytes)
            p[bytes.count] = 0
        }
        // The socket is the only door: 0600 before anyone can connect.
        let old = umask(0o177)
        let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        umask(old)
        guard r == 0, listen(fd, 16) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        chmod(path, 0o600)
        let lfd = fd
        Thread.detachNewThread {
            Thread.current.name = "kwdisplay.accept"
            while true {
                let c = accept(lfd, nil, nil)
                if c < 0 { if errno == EINTR { continue }; log("accept: \(String(cString: strerror(errno)))"); return }
                var one: Int32 = 1
                setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
                var buf: Int32 = 4 << 20
                setsockopt(c, SOL_SOCKET, SO_SNDBUF, &buf, socklen_t(MemoryLayout<Int32>.size))
                onConnection(Connection(fd: c))
            }
        }
    }
}

final class Connection: RecordSink {
    private let fd: Int32
    private let cond = NSCondition()
    private var queue: [Data] = []
    private var queued = 0
    private var closed = false
    /// One whole record (type, payload); called on the reader thread.
    var onRecord: ((UInt8, Data) -> Void)?
    /// The stream ended (either side); called once, on the reader thread.
    var onClose: (() -> Void)?
    /// Called on the writer thread after each stream-0 VIDEO_FRAME's write: its captured-to-written ms.
    var onWritten: ((Double) -> Void)?

    init(fd: Int32) { self.fd = fd }

    func start() {
        Thread.detachNewThread { [self] in
            Thread.current.name = "kwdisplay.read"
            readLoop()
            close()
            onClose?()
        }
        Thread.detachNewThread { [self] in
            Thread.current.name = "kwdisplay.write"
            writeLoop()
        }
    }

    var backlog: Int { cond.lock(); defer { cond.unlock() }; return queued }

    @discardableResult
    func send(_ record: Data, _ cls: RecordClass) -> Bool {
        cond.lock()
        defer { cond.unlock() }
        if closed { return false }
        queue.append(record)
        queued += record.count
        cond.signal()
        return true
    }

    func close() {
        cond.lock()
        if !closed {
            closed = true
            shutdown(fd, SHUT_RDWR)
        }
        cond.broadcast()
        cond.unlock()
    }

    private func readLoop() {
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 256 << 10)
        while true {
            let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return }
            buf.append(contentsOf: chunk[0..<n])
            var o = buf.startIndex
            while buf.endIndex - o >= 5 {
                let len = Int(buf[o]) | Int(buf[o + 1]) << 8 | Int(buf[o + 2]) << 16 | Int(buf[o + 3]) << 24
                guard len >= 1, len <= maxRecord else { log("a record of \(len) bytes: closing"); return }
                guard buf.endIndex - o - 4 >= len else { break }
                let type = buf[o + 4]
                let payload = buf.subdata(in: o + 5..<o + 4 + len)
                o += 4 + len
                onRecord?(type, payload)
            }
            buf = o == buf.endIndex ? Data() : buf.subdata(in: o..<buf.endIndex)
        }
    }

    private func writeLoop() {
        while true {
            cond.lock()
            while queue.isEmpty && !closed { cond.wait() }
            if closed { cond.unlock(); Darwin.close(fd); return }
            let batch = queue
            queue.removeAll(keepingCapacity: true)
            cond.unlock()
            for d in batch {
                let ok = d.withUnsafeBytes { p -> Bool in
                    var off = 0
                    while off < p.count {
                        let n = write(fd, p.baseAddress! + off, p.count - off)
                        if n < 0 { if errno == EINTR { continue }; return false }
                        off += n
                    }
                    return true
                }
                cond.lock(); queued -= d.count; cond.unlock()
                if !ok { close(); break }
                // A stream-0 VIDEO_FRAME: length, type, u32 stream, u8 flags, f64 captured at 10.
                if d.count > 18, d[d.startIndex + 4] == Out.videoFrame.rawValue, let w = onWritten {
                    let (stream, captured) = d.withUnsafeBytes {
                        ($0.loadUnaligned(fromByteOffset: 5, as: UInt32.self), Double(bitPattern: UInt64(littleEndian: $0.loadUnaligned(fromByteOffset: 10, as: UInt64.self))))
                    }
                    if stream == 0 { w(wallMs() - captured) }
                }
            }
        }
    }
}
