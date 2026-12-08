// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode's transport (node/PROTOCOL.md, Transport): one TCP connection,
//! raw (`[u32 len][frame]` after the magic) or a WebSocket (one binary
//! message per frame), with latency and bandwidth injection (KWNODE_NET).
//!
//! Threads: one thread receives (`recv`, which also answers WebSocket
//! pings); any thread sends (`send`), one frame at a time under
//! `send_mutex`. `shutdown` from any thread ends both. With KWNODE_NET,
//! `send` queues the frame and returns, as a link does not hold its
//! sender; a delivery thread writes each frame when it is due.

const std = @import("std");
const proto = @import("proto.zig");
const os = @import("os.zig");
const max_frame = proto.max_frame;

/// KWNODE_NET="rtt=40ms,jitter=5ms,bw=50mbit": each side delivers what it
/// sends half the round trip (plus jitter) after it was sent, as a link
/// does: frames sent back to back are in flight together (their latency
/// overlaps), each takes its size over the bandwidth after the one before,
/// and none overtakes another. A loopback test sees the internet's costs.
pub const NetSim = struct {
    half_rtt_ns: u64 = 0,
    jitter_ns: u64 = 0,
    /// Bits per second; 0 = unlimited.
    bw: u64 = 0,
    rng: u64 = 0x2545_f491_4f6c_dd1d,
    /// When the last frame is delivered (ns, the awake clock).
    last_due_ns: i96 = 0,

    pub fn parse(s: []const u8) NetSim {
        var n: NetSim = .{};
        var it = std.mem.splitScalar(u8, s, ',');
        while (it.next()) |kv| {
            const eq = std.mem.indexOfScalar(u8, kv, '=') orelse continue;
            const k = std.mem.trim(u8, kv[0..eq], " ");
            const v = std.mem.trim(u8, kv[eq + 1 ..], " ");
            if (std.mem.eql(u8, k, "rtt")) n.half_rtt_ns = duration(v) / 2;
            if (std.mem.eql(u8, k, "jitter")) n.jitter_ns = duration(v);
            if (std.mem.eql(u8, k, "bw")) n.bw = rate(v);
        }
        return n;
    }
    pub fn active(n: *const NetSim) bool {
        return n.half_rtt_ns != 0 or n.jitter_ns != 0 or n.bw != 0;
    }
    /// When `bytes` sent at `sent_ns` are delivered: after the latency, and
    /// after the frame before it plus this one's transmission time.
    pub fn due(n: *NetSim, sent_ns: i96, bytes: usize) i96 {
        var latency = n.half_rtt_ns;
        if (n.jitter_ns != 0) {
            n.rng ^= n.rng << 13;
            n.rng ^= n.rng >> 7;
            n.rng ^= n.rng << 17;
            latency += n.rng % n.jitter_ns;
        }
        const tx: u64 = if (n.bw != 0) @intCast(@as(u128, bytes) * 8 * std.time.ns_per_s / n.bw) else 0;
        const at = @max(sent_ns + latency, n.last_due_ns) + tx;
        n.last_due_ns = at;
        return at;
    }
    fn duration(v: []const u8) u64 {
        const units = [_]struct { []const u8, u64 }{ .{ "ms", std.time.ns_per_ms }, .{ "us", std.time.ns_per_us }, .{ "s", std.time.ns_per_s } };
        for (units) |u| if (std.mem.endsWith(u8, v, u[0])) {
            const x = std.fmt.parseFloat(f64, v[0 .. v.len - u[0].len]) catch return 0;
            return @intFromFloat(x * @as(f64, @floatFromInt(u[1])));
        };
        return std.fmt.parseInt(u64, v, 10) catch 0;
    }
    fn rate(v: []const u8) u64 {
        const units = [_]struct { []const u8, u64 }{ .{ "gbit", 1_000_000_000 }, .{ "mbit", 1_000_000 }, .{ "kbit", 1_000 } };
        for (units) |u| if (std.mem.endsWith(u8, v, u[0])) {
            const x = std.fmt.parseFloat(f64, v[0 .. v.len - u[0].len]) catch return 0;
            return @intFromFloat(x * @as(f64, @floatFromInt(u[1])));
        };
        return std.fmt.parseInt(u64, v, 10) catch 0;
    }
};

/// KWNODE_NET's frames in flight, delivered in order by their own thread.
const Delay = struct {
    const Frame = struct { due: i96, bytes: []u8 };
    const gpa = std.heap.smp_allocator;

    mutex: std.Io.Mutex = .init,
    queue: std.ArrayList(Frame) = .empty,
    head: usize = 0,
    /// Bumped at each push and at quit (the delivery thread's futex word).
    seq: std.atomic.Value(u32) = .init(0),
    quit: bool = false,
    thread: ?std.Thread = null,
    /// The first failed write: later sends return it.
    err: ?anyerror = null,
};

/// One connection: raw (`[u32 len][frame]` after the magic) or a WebSocket
/// (one binary message per frame, which a browser may split into several
/// WebSocket frames). Counts the bytes it moves (the frames' own sizes).
pub const Conn = struct {
    io: std.Io,
    stream: std.Io.net.Stream,
    reader: std.Io.net.Stream.Reader,
    writer: std.Io.net.Stream.Writer,
    ws: ?std.http.Server.WebSocket = null,
    /// Held around every write (frames, and the pongs the reader sends).
    send_mutex: std.Io.Mutex = .init,
    /// A fragmented WebSocket message, joined (max_frame; allocated at the first one).
    msg: ?[]u8 = null,
    net: NetSim = .{},
    delay: Delay = .{},
    /// bytes_out under send_mutex, bytes_in on the receiving thread.
    bytes_out: u64 = 0,
    bytes_in: u64 = 0,

    /// `rbuf` must hold a whole frame plus its header (max_frame + 16).
    pub fn init(c: *Conn, io: std.Io, stream: std.Io.net.Stream, rbuf: []u8, wbuf: []u8) void {
        c.* = .{
            .io = io,
            .stream = stream,
            .reader = stream.reader(io, rbuf),
            .writer = stream.writer(io, wbuf),
        };
        setNoDelay(stream.socket.handle);
    }

    pub fn send(c: *Conn, frame: []const u8) !void {
        if (frame.len > max_frame) return error.FrameTooLarge;
        if (c.net.active()) return c.sendLater(frame);
        return c.write(frame);
    }

    /// Queues `frame` for its due time (KWNODE_NET): the caller goes on at once.
    fn sendLater(c: *Conn, frame: []const u8) !void {
        const d = &c.delay;
        d.mutex.lockUncancelable(c.io);
        defer d.mutex.unlock(c.io);
        if (d.err) |e| return e;
        if (d.quit) return error.ConnectionClosed;
        const bytes = try Delay.gpa.dupe(u8, frame);
        errdefer Delay.gpa.free(bytes);
        if (d.thread == null) d.thread = try std.Thread.spawn(.{}, deliver, .{c});
        const due = c.net.due(std.Io.Clock.awake.now(c.io).toNanoseconds(), frame.len);
        try d.queue.append(Delay.gpa, .{ .due = due, .bytes = bytes });
        _ = d.seq.fetchAdd(1, .release);
        c.io.futexWake(u32, &d.seq.raw, 1);
    }

    /// The delivery thread: each queued frame at its due time, in order, until close.
    fn deliver(c: *Conn) void {
        const d = &c.delay;
        while (true) {
            d.mutex.lockUncancelable(c.io);
            while (d.head == d.queue.items.len and !d.quit) {
                const seq = d.seq.load(.acquire);
                d.mutex.unlock(c.io);
                c.io.futexWaitUncancelable(u32, &d.seq.raw, seq);
                d.mutex.lockUncancelable(c.io);
            }
            if (d.quit) return d.mutex.unlock(c.io);
            const f = d.queue.items[d.head];
            d.head += 1;
            if (d.head == d.queue.items.len) {
                d.queue.clearRetainingCapacity();
                d.head = 0;
            }
            d.mutex.unlock(c.io);
            defer Delay.gpa.free(f.bytes);
            const wait = f.due - std.Io.Clock.awake.now(c.io).toNanoseconds();
            if (wait > 0) std.Io.sleep(c.io, .fromNanoseconds(@intCast(wait)), .awake) catch {};
            c.write(f.bytes) catch |e| {
                d.mutex.lockUncancelable(c.io);
                d.err = d.err orelse e;
                d.mutex.unlock(c.io);
            };
        }
    }

    fn write(c: *Conn, frame: []const u8) !void {
        c.send_mutex.lockUncancelable(c.io);
        defer c.send_mutex.unlock(c.io);
        c.bytes_out += frame.len;
        if (c.ws) |*ws| {
            try ws.writeMessage(frame, .binary);
            return;
        }
        var len: [4]u8 = undefined;
        std.mem.writeInt(u32, &len, @intCast(frame.len), .little);
        try c.writer.interface.writeAll(&len);
        try c.writer.interface.writeAll(frame);
        try c.writer.interface.flush();
    }

    /// The next frame; valid until the next recv.
    pub fn recv(c: *Conn) ![]const u8 {
        const f = try c.recvAny();
        c.bytes_in += f.len;
        return f;
    }

    fn recvAny(c: *Conn) ![]const u8 {
        if (c.ws) |*ws| return readWsMessage(ws.input, &c.msg, c);
        const r = &c.reader.interface;
        const n = try r.takeInt(u32, .little);
        if (n > max_frame) return error.FrameTooLarge;
        return try r.take(n);
    }

    /// Ends the connection both ways (any thread): a blocked recv or send
    /// returns an error.
    pub fn shutdown(c: *Conn) void {
        c.stream.shutdown(c.io, .both) catch {};
    }

    /// After the last recv and send. Frames still in flight are dropped.
    pub fn close(c: *Conn) void {
        const d = &c.delay;
        d.mutex.lockUncancelable(c.io);
        d.quit = true;
        _ = d.seq.fetchAdd(1, .release);
        d.mutex.unlock(c.io);
        c.io.futexWake(u32, &d.seq.raw, 1);
        if (d.thread) |t| t.join();
        for (d.queue.items[d.head..]) |f| Delay.gpa.free(f.bytes);
        d.queue.deinit(Delay.gpa);
        c.stream.close(c.io);
        if (c.msg) |m| std.heap.page_allocator.free(m);
        c.msg = null;
    }

    fn pong(c: *Conn, payload: []const u8) !void {
        c.send_mutex.lockUncancelable(c.io);
        defer c.send_mutex.unlock(c.io);
        try c.ws.?.writeMessage(payload, .pong);
    }
};

/// XORs a client's frame payload with its mask, 32 bytes at a time.
fn unmask(p: []u8, mask: [4]u8) void {
    const V = @Vector(32, u8);
    const m: V = std.simd.repeat(32, @as(@Vector(4, u8), mask));
    var i: usize = 0;
    while (i + 32 <= p.len) : (i += 32) {
        const v: V = p[i..][0..32].*;
        p[i..][0..32].* = v ^ m;
    }
    while (i < p.len) : (i += 1) p[i] ^= mask[i & 3];
}

/// The next binary WebSocket message from a client (masked frames): one
/// frame's payload in `in`'s buffer, or its fragments joined in `msg`.
/// Answers pings on `conn` (none: ignored), skips pongs. Valid until the next call.
fn readWsMessage(in: *std.Io.Reader, msg: *?[]u8, conn: ?*Conn) ![]const u8 {
    const WS = std.http.Server.WebSocket;
    var have: usize = 0;
    var started = false;
    while (true) {
        const h = try in.takeArray(2);
        const h0: WS.Header0 = @bitCast(h[0]);
        const h1: WS.Header1 = @bitCast(h[1]);
        if (!h1.mask) return error.MissingMaskBit;
        const len: usize = switch (h1.payload_len) {
            .len16 => try in.takeInt(u16, .big),
            .len64 => std.math.cast(usize, try in.takeInt(u64, .big)) orelse return error.FrameTooLarge,
            else => @intFromEnum(h1.payload_len),
        };
        if (len > max_frame) return error.FrameTooLarge;
        const mask = (try in.takeArray(4)).*;
        const payload = try in.take(len);
        unmask(payload, mask);
        switch (h0.opcode) {
            .ping => {
                if (conn) |c| try c.pong(payload);
                continue;
            },
            .pong => continue,
            .connection_close => return error.ConnectionClose,
            .binary => {
                if (started) return error.UnexpectedMessage;
                if (h0.fin) return payload;
                started = true;
            },
            .continuation => if (!started) return error.UnexpectedMessage,
            else => return error.UnexpectedMessage,
        }
        if (have + len > max_frame) return error.FrameTooLarge;
        const buf = msg.* orelse b: {
            const m = try std.heap.page_allocator.alloc(u8, max_frame);
            msg.* = m;
            break :b m;
        };
        @memcpy(buf[have..][0..len], payload);
        have += len;
        if (h0.fin) return buf[0..have];
    }
}

/// Small round trips matter more than packet counts here.
pub fn setNoDelay(fd: std.posix.socket_t) void {
    const one: c_int = 1;
    // TCP_NODELAY is 1 on both.
    _ = os.setsockopt(fd, os.IPPROTO.TCP, std.posix.TCP.NODELAY, std.mem.asBytes(&one), @sizeOf(c_int));
}

/// A peer that vanished (no FIN: a sleeping laptop, a lost route) ends its
/// connection within about 25 s rather than never.
pub fn setKeepalive(fd: std.posix.socket_t) void {
    const opts = if (os.is_linux) blk: {
        const linux = std.os.linux;
        break :blk [_][3]u32{
            .{ linux.SOL.SOCKET, linux.SO.KEEPALIVE, 1 },
            .{ linux.IPPROTO.TCP, linux.TCP.KEEPIDLE, 10 },
            .{ linux.IPPROTO.TCP, linux.TCP.KEEPINTVL, 5 },
            .{ linux.IPPROTO.TCP, linux.TCP.KEEPCNT, 3 },
            .{ linux.IPPROTO.TCP, linux.TCP.USER_TIMEOUT, 25_000 },
        };
    } else blk: {
        // No TCP_USER_TIMEOUT: unacknowledged data drops the connection after 25 s instead.
        const darwin = @import("os_darwin.zig");
        break :blk [_][3]u32{
            .{ os.SOL.SOCKET, os.SO.KEEPALIVE, 1 },
            .{ os.IPPROTO.TCP, darwin.TCP_KEEPALIVE, 10 },
            .{ os.IPPROTO.TCP, darwin.TCP_KEEPINTVL, 5 },
            .{ os.IPPROTO.TCP, darwin.TCP_KEEPCNT, 3 },
            .{ os.IPPROTO.TCP, darwin.TCP_RXT_CONNDROPTIME, 25 },
        };
    };
    for (opts) |o| {
        const v: c_int = @intCast(o[2]);
        _ = os.setsockopt(fd, @intCast(o[0]), o[1], std.mem.asBytes(&v), @sizeOf(c_int));
    }
}

test "WebSocket messages: whole, fragmented, with a ping between" {
    const mask = [4]u8{ 0x11, 0x22, 0x33, 0x44 };
    var wire: [256]u8 = undefined;
    var n: usize = 0;
    const frame = struct {
        fn add(w: []u8, at: *usize, b0: u8, data: []const u8, m: [4]u8) void {
            w[at.*] = b0;
            w[at.* + 1] = 0x80 | @as(u8, @intCast(data.len));
            @memcpy(w[at.* + 2 ..][0..4], &m);
            for (data, 0..) |d, i| w[at.* + 6 + i] = d ^ m[i & 3];
            at.* += 6 + data.len;
        }
    };
    frame.add(&wire, &n, 0x82, "whole", mask); // binary, fin
    frame.add(&wire, &n, 0x02, "frag", mask); // binary, not fin
    frame.add(&wire, &n, 0x89, "p", mask); // ping between fragments
    frame.add(&wire, &n, 0x00, "men", mask); // continuation
    frame.add(&wire, &n, 0x80, "ted", mask); // continuation, fin
    var long: [100]u8 = undefined;
    for (&long, 0..) |*b, i| b.* = @truncate(i * 31 + 7);
    frame.add(&wire, &n, 0x82, &long, mask); // unmasked 32 bytes at a time, then the tail
    var in: std.Io.Reader = .fixed(wire[0..n]);
    var msg: ?[]u8 = null;
    defer if (msg) |m| std.heap.page_allocator.free(m);
    try std.testing.expectEqualStrings("whole", try readWsMessage(&in, &msg, null));
    try std.testing.expectEqualStrings("fragmented", try readWsMessage(&in, &msg, null));
    try std.testing.expectEqualSlices(u8, &long, try readWsMessage(&in, &msg, null));
    try std.testing.expectError(error.EndOfStream, readWsMessage(&in, &msg, null));
}

test "KWNODE_NET parsing" {
    var n = NetSim.parse("rtt=40ms, bw=8mbit");
    try std.testing.expectEqual(20 * std.time.ns_per_ms, n.half_rtt_ns);
    const ms = std.time.ns_per_ms;
    // 1000 bytes at 8 Mbit/s = 1 ms, plus 20 ms.
    try std.testing.expectEqual(21 * ms, n.due(0, 1000));
    // Sent right after it: in flight together, delivered 1 ms (its transmission) later, not 21.
    try std.testing.expectEqual(22 * ms, n.due(0, 1000));
    // Sent once the link is idle again: the latency alone counts.
    try std.testing.expectEqual(121 * ms, n.due(100 * ms, 1000));
}

test "WebSocket parser on random and mutated input: errors, never a crash" {
    var rng = std.Random.DefaultPrng.init(0x6b776e6f6465);
    const r = rng.random();
    var wire: [512]u8 = undefined;
    for (0..20000) |round| {
        const n = r.uintLessThan(usize, wire.len);
        r.bytes(wire[0..n]);
        // Half the rounds start with a valid masked binary header, so that the
        // lengths and the fragment logic are reached.
        if (round % 2 == 0 and n >= 6) {
            wire[0] = if (r.boolean()) 0x82 else r.int(u8);
            wire[1] = 0x80 | @as(u8, r.uintLessThan(u8, 128));
        }
        var in: std.Io.Reader = .fixed(wire[0..n]);
        var msg: ?[]u8 = null;
        defer if (msg) |m| std.heap.page_allocator.free(m);
        while (true) {
            const m = readWsMessage(&in, &msg, null) catch break;
            try std.testing.expect(m.len <= max_frame);
        }
    }
}

test "a WebSocket message longer than a frame is refused before it is read" {
    // Binary, 64-bit length 2^63: no allocation, no read past the header.
    const wire = [_]u8{ 0x82, 0xff, 0x80, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4 };
    var in: std.Io.Reader = .fixed(&wire);
    var msg: ?[]u8 = null;
    try std.testing.expectError(error.FrameTooLarge, readWsMessage(&in, &msg, null));
    try std.testing.expectEqual(null, msg);
}
