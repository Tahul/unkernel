// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The kwnode wire protocol (node/PROTOCOL.md): message types, encoding,
//! page encodings, and the transport (length-prefixed TCP or WebSocket)
//! with latency and bandwidth injection (KWNODE_NET).

const std = @import("std");

pub const version: u16 = 1;
/// First bytes of a raw TCP connection (a WebSocket one starts "GET ").
pub const raw_magic = "KWN1";
/// Largest frame either side sends or accepts.
pub const max_frame: usize = 8 << 20;
pub const page_size: usize = 4096;

pub const Type = enum(u8) {
    hello = 0x01,
    offer = 0x02,
    lease = 0x03,
    leased = 0x04,
    err = 0x05,
    ping = 0x06,
    pong = 0x07,
    join = 0x08,
    joined = 0x09,
    run = 0x10,
    event = 0x11,
    interrupt = 0x12,
    dirty = 0x13,
    sync = 0x14,
    synced = 0x15,
    blk_read = 0x30,
    blk_data = 0x31,
    blk_write = 0x32,
    blk_done = 0x33,
    blk_discard = 0x34,
    open = 0x20,
    opened = 0x21,
    data = 0x22,
    close = 0x23,
    _,
};

pub const ErrCode = enum(u16) {
    version = 1,
    auth = 2,
    busy = 3,
    too_much = 4,
    protocol = 5,
    no_lease = 6,
    unavailable = 7,
    _,
};

/// OFFER flags.
pub const offer_gpu_vk: u32 = 1 << 0;
pub const offer_gpu_gl: u32 = 1 << 1;
pub const offer_exec_native: u32 = 1 << 2;
pub const offer_exec_wasmtime: u32 = 1 << 3;
pub const offer_gpu_smi: u32 = 1 << 4;

/// Each leased core's page cache; the rest of a lease's memory is its swap store.
pub const core_cache: u64 = 256 << 20;

/// RUN flags.
pub const run_drop_all: u32 = 1 << 0;
/// Keep the dirty pages on the node at KW_EV_BUDGET (SYNC or the next other event brings them).
pub const run_lazy: u32 = 1 << 1;
/// DIRTY frames are cut at about this size.
pub const dirty_chunk: usize = 4 << 20;

/// OPEN kinds.
pub const Kind = enum(u8) { vk = 1, gl = 2, smi = 3, _ };

/// Page permission byte (RUN pages).
pub const perm_r: u8 = 1;
pub const perm_w: u8 = 2;
pub const perm_x: u8 = 4;

/// Page encodings.
pub const Enc = enum(u8) {
    /// All zeros; no data.
    zero = 0,
    /// 4096 raw bytes.
    raw = 1,
    /// Runs against zero: [u16 zeros][u16 n][n bytes]... covering the page.
    rle = 2,
    /// The same runs over (new XOR the copy the receiver holds). A page whose
    /// runs would be larger than itself goes as raw instead.
    xor_rle = 3,
    _,
};

/// Size of struct kw_regs (include/kw_emu.h).
pub const regs_size = 800;

pub const Builder = struct {
    list: std.ArrayList(u8) = .empty,
    gpa: std.mem.Allocator,

    pub fn init(gpa: std.mem.Allocator, t: Type, chan: u16) !Builder {
        var b: Builder = .{ .gpa = gpa };
        try b.list.ensureTotalCapacity(gpa, 64);
        try b.int(u8, @intFromEnum(t));
        try b.int(u8, 0);
        try b.int(u16, chan);
        return b;
    }
    pub fn reset(b: *Builder, t: Type, chan: u16) !void {
        b.list.clearRetainingCapacity();
        try b.int(u8, @intFromEnum(t));
        try b.int(u8, 0);
        try b.int(u16, chan);
    }
    pub fn deinit(b: *Builder) void {
        b.list.deinit(b.gpa);
    }
    pub fn int(b: *Builder, comptime T: type, v: T) !void {
        var buf: [@sizeOf(T)]u8 = undefined;
        std.mem.writeInt(T, &buf, v, .little);
        try b.list.appendSlice(b.gpa, &buf);
    }
    pub fn bytes(b: *Builder, s: []const u8) !void {
        try b.list.appendSlice(b.gpa, s);
    }
    pub fn str(b: *Builder, s: []const u8) !void {
        try b.int(u16, @intCast(@min(s.len, 0xffff)));
        try b.list.appendSlice(b.gpa, s[0..@min(s.len, 0xffff)]);
    }
    pub fn len(b: *const Builder) usize {
        return b.list.items.len;
    }
    /// Overwrites a u32 written earlier at `at`.
    pub fn patch32(b: *Builder, at: usize, v: u32) void {
        std.mem.writeInt(u32, b.list.items[at..][0..4], v, .little);
    }
    /// Appends `page` encoded against zero (`base` null) or as XOR against
    /// `base`: the encoding byte, then its data.
    pub fn page(b: *Builder, data: *const [page_size]u8, base: ?*const [page_size]u8) !void {
        var diff: [page_size]u8 = undefined;
        const src: *const [page_size]u8 = if (base) |bp| blk: {
            for (&diff, data, bp) |*d, x, y| d.* = x ^ y;
            break :blk &diff;
        } else data;
        if (std.mem.allEqual(u8, src, 0)) {
            // XOR of identical pages is "unchanged"; send it as an empty run list.
            if (base != null) {
                try b.int(u8, @intFromEnum(Enc.xor_rle));
                try b.int(u16, @intCast(page_size));
                try b.int(u16, 0);
            } else try b.int(u8, @intFromEnum(Enc.zero));
            return;
        }
        const at = b.len();
        try b.int(u8, @intFromEnum(if (base != null) Enc.xor_rle else Enc.rle));
        var i: usize = 0;
        while (i < page_size) {
            var z = i;
            while (z < page_size and src[z] == 0) z += 1;
            // A literal run ends at 8 zeros in a row (shorter gaps cost more as runs).
            var e = z;
            while (e < page_size) {
                if (src[e] != 0) {
                    e += 1;
                    continue;
                }
                var k = e;
                while (k < page_size and k < e + 8 and src[k] == 0) k += 1;
                if (k == page_size or k == e + 8) break;
                e = k;
            }
            try b.int(u16, @intCast(z - i));
            try b.int(u16, @intCast(e - z));
            try b.bytes(src[z..e]);
            i = e;
        }
        if (b.len() - at > page_size + 1) {
            b.list.shrinkRetainingCapacity(at);
            try b.int(u8, @intFromEnum(Enc.raw));
            try b.bytes(data);
        }
    }
};

pub const Cursor = struct {
    buf: []const u8,
    pos: usize = 0,

    pub fn int(c: *Cursor, comptime T: type) !T {
        if (c.pos + @sizeOf(T) > c.buf.len) return error.Truncated;
        const v = std.mem.readInt(T, c.buf[c.pos..][0..@sizeOf(T)], .little);
        c.pos += @sizeOf(T);
        return v;
    }
    pub fn take(c: *Cursor, n: usize) ![]const u8 {
        if (c.pos + n > c.buf.len) return error.Truncated;
        defer c.pos += n;
        return c.buf[c.pos..][0..n];
    }
    pub fn str(c: *Cursor) ![]const u8 {
        return c.take(try c.int(u16));
    }
    /// Decodes a page written by Builder.page into `out` (which holds the
    /// base for xor_rle).
    pub fn page(c: *Cursor, out: *[page_size]u8) !void {
        const e: Enc = @enumFromInt(try c.int(u8));
        switch (e) {
            .zero => @memset(out, 0),
            .raw => @memcpy(out, try c.take(page_size)),
            .rle, .xor_rle => {
                if (e == .rle) @memset(out, 0);
                var i: usize = 0;
                while (i < page_size) {
                    const z = try c.int(u16);
                    const n = try c.int(u16);
                    i += z;
                    if (i + n > page_size) return error.BadPage;
                    const lit = try c.take(n);
                    if (e == .rle) {
                        @memcpy(out[i..][0..n], lit);
                    } else for (out[i..][0..n], lit) |*d, x| {
                        d.* ^= x;
                    }
                    i += n;
                }
            },
            _ => return error.BadPage,
        }
    }
};

pub const Header = struct { t: Type, chan: u16 };

pub fn header(frame: []const u8) !Header {
    if (frame.len < 4) return error.Truncated;
    return .{ .t = @enumFromInt(frame[0]), .chan = std.mem.readInt(u16, frame[2..4], .little) };
}

// ---- network conditions ---------------------------------------------------------

/// KWNODE_NET="rtt=40ms,jitter=5ms,bw=50mbit": each side delays what it
/// sends by half the round trip (plus jitter) and by its size over the
/// bandwidth, so a loopback test sees the internet's costs.
pub const NetSim = struct {
    half_rtt_ns: u64 = 0,
    jitter_ns: u64 = 0,
    /// Bits per second; 0 = unlimited.
    bw: u64 = 0,
    rng: u64 = 0x2545_f491_4f6c_dd1d,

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
    /// Nanoseconds to wait before sending `bytes`.
    pub fn delay(n: *NetSim, bytes: usize) u64 {
        var d = n.half_rtt_ns;
        if (n.jitter_ns != 0) {
            n.rng ^= n.rng << 13;
            n.rng ^= n.rng >> 7;
            n.rng ^= n.rng << 17;
            d += n.rng % n.jitter_ns;
        }
        if (n.bw != 0) d += @intCast(@as(u128, bytes) * 8 * std.time.ns_per_s / n.bw);
        return d;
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

// ---- transport --------------------------------------------------------------------

/// One connection: raw (`[u32 len][frame]` after the magic) or a WebSocket
/// (one binary message per frame, which a browser may split into several
/// WebSocket frames). Counts what it moves.
pub const Conn = struct {
    io: std.Io,
    stream: std.Io.net.Stream,
    reader: std.Io.net.Stream.Reader,
    writer: std.Io.net.Stream.Writer,
    ws: ?std.http.Server.WebSocket = null,
    /// A fragmented WebSocket message, joined (max_frame; allocated at the first one).
    msg: ?[]u8 = null,
    net: NetSim = .{},
    frames_out: u64 = 0,
    frames_in: u64 = 0,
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
        setNoDelay(stream);
    }

    pub fn send(c: *Conn, frame: []const u8) !void {
        if (frame.len > max_frame) return error.FrameTooLarge;
        if (c.net.active()) try std.Io.sleep(c.io, .fromNanoseconds(@intCast(c.net.delay(frame.len))), .awake);
        c.frames_out += 1;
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
        c.frames_in += 1;
        c.bytes_in += f.len;
        return f;
    }

    fn recvAny(c: *Conn) ![]const u8 {
        if (c.ws) |*ws| return readWsMessage(ws.input, &c.msg, ws);
        const r = &c.reader.interface;
        const n = try r.takeInt(u32, .little);
        if (n > max_frame) return error.FrameTooLarge;
        return try r.take(n);
    }

    pub fn close(c: *Conn) void {
        c.stream.close(c.io);
        if (c.msg) |m| std.heap.page_allocator.free(m);
        c.msg = null;
    }
};

/// The next binary WebSocket message from a client (masked frames): one
/// frame's payload in `in`'s buffer, or its fragments joined in `msg`.
/// Answers pings on `ws` (none: ignored), skips pongs. Valid until the next call.
fn readWsMessage(in: *std.Io.Reader, msg: *?[]u8, ws: ?*std.http.Server.WebSocket) ![]const u8 {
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
        for (payload, 0..) |*b, i| b.* ^= mask[i & 3];
        switch (h0.opcode) {
            .ping => {
                if (ws) |w| try w.writeMessage(payload, .pong);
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
pub fn setNoDelay(stream: std.Io.net.Stream) void {
    const one: c_int = 1;
    _ = std.os.linux.setsockopt(stream.socket.handle, std.os.linux.IPPROTO.TCP, std.os.linux.TCP.NODELAY, std.mem.asBytes(&one), @sizeOf(c_int));
}

test "page encodings round-trip" {
    const gpa = std.testing.allocator;
    var b = try Builder.init(gpa, .run, 0);
    defer b.deinit();
    var p: [page_size]u8 = @splat(0);
    var q: [page_size]u8 = @splat(0);
    try b.page(&p, null); // zero
    p[10] = 1;
    p[11] = 2;
    p[4000] = 9;
    try b.page(&p, null); // rle
    var r: [page_size]u8 = undefined;
    for (&r, 0..) |*x, i| x.* = @truncate(i * 7 + 1);
    try b.page(&r, null); // raw (rle would be larger)
    q = p;
    q[100] = 5;
    try b.page(&q, &p); // xor against p
    try b.page(&p, &p); // unchanged
    var c: Cursor = .{ .buf = b.list.items[4..] };
    var out: [page_size]u8 = @splat(0xaa);
    try c.page(&out);
    try std.testing.expect(std.mem.allEqual(u8, &out, 0));
    try c.page(&out);
    try std.testing.expectEqualSlices(u8, &p, &out);
    try c.page(&out);
    try std.testing.expectEqualSlices(u8, &r, &out);
    out = p;
    try c.page(&out);
    try std.testing.expectEqualSlices(u8, &q, &out);
    try c.page(&out);
    try std.testing.expectEqualSlices(u8, &q, &out);
    try std.testing.expectEqual(c.buf.len, c.pos);
}

test "WebSocket messages: whole, fragmented, with a ping between" {
    const mask = [4]u8{ 0x11, 0x22, 0x33, 0x44 };
    var wire: [64]u8 = undefined;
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
    var in: std.Io.Reader = .fixed(wire[0..n]);
    var msg: ?[]u8 = null;
    defer if (msg) |m| std.heap.page_allocator.free(m);
    try std.testing.expectEqualStrings("whole", try readWsMessage(&in, &msg, null));
    try std.testing.expectEqualStrings("fragmented", try readWsMessage(&in, &msg, null));
    try std.testing.expectError(error.EndOfStream, readWsMessage(&in, &msg, null));
}

test "KWNODE_NET parsing" {
    var n = NetSim.parse("rtt=40ms, bw=8mbit");
    try std.testing.expectEqual(20 * std.time.ns_per_ms, n.half_rtt_ns);
    // 1000 bytes at 8 Mbit/s = 1 ms, plus 20 ms.
    try std.testing.expectEqual(21 * std.time.ns_per_ms, n.delay(1000));
}
