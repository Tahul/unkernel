// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The kwnode wire protocol (node/PROTOCOL.md): message types, frame
//! building and parsing, page encodings. The transport is transport.zig.
//! Pure functions and values: any thread.

const std = @import("std");
const transport = @import("transport.zig");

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
    blk_readz = 0x35,
    blk_dataz = 0x36,
    blk_writez = 0x37,
    open = 0x20,
    opened = 0x21,
    data = 0x22,
    close = 0x23,
    stats = 0x40,
    stats_reply = 0x41,
    volumes = 0x50,
    volume_list = 0x51,
    claim = 0x52,
    claimed = 0x53,
    vread = 0x54,
    vdata = 0x55,
    vwrite = 0x56,
    vdone = 0x57,
    vflush = 0x58,
    vdiscard = 0x59,
    release = 0x5a,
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
pub const offer_gpu_frames: u32 = 1 << 5;
/// BLK_READZ and BLK_WRITEZ (swap pages packed and compressed).
pub const offer_blk_zip: u32 = 1 << 6;
/// SERVICE streams (the names are not in the offer).
pub const offer_services: u32 = 1 << 7;
/// EXEC streams.
pub const offer_exec: u32 = 1 << 8;
/// EXEC programs see the GPU (node/README.md, Native GPU apps).
pub const offer_exec_gpu: u32 = 1 << 9;
/// Volumes (VOLUMES, CLAIM, V*; WATCH streams).
pub const offer_volumes: u32 = 1 << 10;
/// The cores run on the CPU itself (Hypervisor.framework; README.md, Executors).
pub const offer_exec_hvf: u32 = 1 << 11;
/// DISPLAY streams: macOS apps and simulators (node/DISPLAY.md).
pub const offer_display: u32 = 1 << 12;

/// Each leased core's page cache; the rest of a lease's memory is its swap store.
pub const core_cache: u64 = 256 << 20;

/// RUN flags.
pub const run_drop_all: u32 = 1 << 0;
/// Keep the dirty pages on the node at KW_EV_BUDGET (SYNC or the next other event brings them).
pub const run_lazy: u32 = 1 << 1;
/// DIRTY frames are cut at about this size.
pub const dirty_chunk: usize = 4 << 20;

/// OPEN kinds.
pub const Kind = enum(u8) { vk = 1, gl = 2, smi = 3, frames = 4, exec = 5, service = 6, watch = 7, display = 8, _ };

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
    /// An ERROR frame (`u16 code, str message`).
    pub fn errorFrame(b: *Builder, code: ErrCode, chan: u16, msg: []const u8) !void {
        try b.reset(.err, chan);
        try b.int(u16, @intFromEnum(code));
        try b.str(msg);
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
            // In vectors: the element loop compiled to bytes.
            const V = @Vector(32, u8);
            var k: usize = 0;
            while (k < page_size) : (k += 32) diff[k..][0..32].* = @as(V, data[k..][0..32].*) ^ @as(V, bp[k..][0..32].*);
            break :blk &diff;
        } else data;
        if (nextNonZero(src, 0) == page_size) {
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
            const z = nextNonZero(src, i);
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

/// The first non-zero byte of `src` from `from` on (page_size if none),
/// 16 bytes at a time: most of a written page's XOR is zeros.
fn nextNonZero(src: *const [page_size]u8, from: usize) usize {
    var i = from;
    while (i < page_size and i % 16 != 0) : (i += 1) if (src[i] != 0) return i;
    while (i < page_size) : (i += 16) {
        const v: @Vector(16, u8) = src[i..][0..16].*;
        if (@reduce(.Or, v) != 0) break;
    }
    while (i < page_size) : (i += 1) if (src[i] != 0) return i;
    return page_size;
}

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

// The transport, for the harness (src/emu/harness_remote.zig).
pub const Conn = transport.Conn;
pub const NetSim = transport.NetSim;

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

test {
    _ = transport;
}

test "page decoding of random input: errors or a page, never a crash or a hang" {
    var rng = std.Random.DefaultPrng.init(0x70616765);
    const r = rng.random();
    var buf: [6000]u8 = undefined;
    var out: [page_size]u8 = undefined;
    for (0..20000) |_| {
        const n = r.uintLessThan(usize, buf.len);
        r.bytes(buf[0..n]);
        if (n > 0) buf[0] = r.uintLessThan(u8, 5);
        var c: Cursor = .{ .buf = buf[0..n] };
        while (c.page(&out)) {} else |_| {}
        try std.testing.expect(c.pos <= n);
        _ = header(buf[0..n]) catch {};
    }
}

test "encoded random pages decode to themselves" {
    var rng = std.Random.DefaultPrng.init(7);
    const r = rng.random();
    var b: Builder = .{ .gpa = std.testing.allocator };
    defer b.deinit();
    var p: [page_size]u8 = undefined;
    var base: [page_size]u8 = undefined;
    for (0..500) |_| {
        // Sparse pages: runs of zeros of random lengths between random bytes.
        for (&p, &base) |*x, *y| {
            x.* = if (r.uintLessThan(u8, 8) == 0) r.int(u8) else 0;
            y.* = if (r.boolean()) x.* else r.int(u8);
        }
        const against = r.boolean();
        b.list.clearRetainingCapacity();
        try b.page(&p, if (against) &base else null);
        try std.testing.expect(b.len() <= 1 + page_size);
        var out: [page_size]u8 = if (against) base else undefined;
        var c: Cursor = .{ .buf = b.list.items };
        try c.page(&out);
        try std.testing.expectEqualSlices(u8, &p, &out);
        try std.testing.expectEqual(b.len(), c.pos);
    }
}
