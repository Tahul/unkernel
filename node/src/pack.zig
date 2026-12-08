// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! Pages packed for the wire (node/PROTOCOL.md, Swap store): a bitmap of
//! the non-zero pages (bit i of byte i / 8: page i), a codec byte, then
//! those pages stored or as one deflate-raw stream. Block volumes' reads
//! and writes (volume.zig) use it on contiguous buffers.
//!
//! A Zip is one thread's: the compressor's state and a scratch buffer.

const std = @import("std");
const flate = std.compress.flate;

pub const page = 4096;
pub const codec_stored: u8 = 0;
pub const codec_deflate: u8 = 1;

/// A thread's compressor (about 224 KiB) and decompression buffer.
pub const Zip = struct {
    c: flate.Compress = undefined,
    out: std.Io.Writer = undefined,
    window: [flate.max_window_len]u8 = undefined,
    scratch: std.ArrayList(u8) = .empty,

    pub fn deinit(z: *Zip, gpa: std.mem.Allocator) void {
        z.scratch.deinit(gpa);
    }
};

/// Appends `data` (whole pages) packed to `out`; deflated if `deflate` and it gets smaller.
pub fn pack(gpa: std.mem.Allocator, data: []const u8, deflate: bool, z: *Zip, out: *std.ArrayList(u8)) !void {
    std.debug.assert(data.len % page == 0);
    const n = data.len / page;
    const map_at = out.items.len;
    try out.appendNTimes(gpa, 0, (n + 7) / 8);
    const codec_at = out.items.len;
    try out.append(gpa, codec_stored);
    var k: usize = 0;
    for (0..n) |i| if (!isZero(data[i * page ..][0..page])) {
        out.items[map_at + i / 8] |= @as(u8, 1) << @intCast(i % 8);
        k += 1;
    };
    if (k == 0) return;
    const data_at = out.items.len;
    try out.ensureUnusedCapacity(gpa, k * page);
    compress: {
        if (!deflate) break :compress;
        z.out = .fixed(out.unusedCapacitySlice()[0 .. k * page - 1]);
        z.c = flate.Compress.init(&z.out, &z.window, .raw, .fastest) catch break :compress;
        for (0..n) |i| if (bit(out.items[map_at..], i)) z.c.writer.writeAll(data[i * page ..][0..page]) catch break :compress;
        z.c.finish() catch break :compress;
        out.items.len += z.out.end;
        out.items[codec_at] = codec_deflate;
        return;
    }
    out.items.len = data_at;
    for (0..n) |i| if (bit(out.items[map_at..], i)) out.appendSliceAssumeCapacity(data[i * page ..][0..page]);
}

/// `packed_` into `out` (whole pages; zero pages written as zeros). Returns the bitmap.
pub fn unpack(gpa: std.mem.Allocator, packed_: []const u8, out: []u8, z: *Zip) ![]const u8 {
    std.debug.assert(out.len % page == 0);
    const n = out.len / page;
    const map_len = (n + 7) / 8;
    if (packed_.len < map_len + 1) return error.Truncated;
    const map = packed_[0..map_len];
    var k: usize = 0;
    for (0..n) |i| k += @intFromBool(bit(map, i));
    const body = packed_[map_len + 1 ..];
    const pages: []const u8 = switch (packed_[map_len]) {
        codec_stored => body,
        codec_deflate => blk: {
            try z.scratch.resize(gpa, k * page);
            var in: std.Io.Reader = .fixed(body);
            var w: std.Io.Writer = .fixed(z.scratch.items);
            var d: flate.Decompress = .init(&in, .raw, &.{});
            const got = d.reader.streamRemaining(&w) catch return error.BadData;
            break :blk z.scratch.items[0..got];
        },
        else => return error.BadData,
    };
    if (pages.len != k * page) return error.BadData;
    var at: usize = 0;
    for (0..n) |i| {
        const dst = out[i * page ..][0..page];
        if (bit(map, i)) {
            @memcpy(dst, pages[at..][0..page]);
            at += page;
        } else @memset(dst, 0);
    }
    return map;
}

pub fn bit(map: []const u8, i: usize) bool {
    return (map[i / 8] >> @intCast(i % 8)) & 1 != 0;
}

fn isZero(p: *const [page]u8) bool {
    const V = @Vector(64, u8);
    var acc: V = @splat(0);
    var i: usize = 0;
    while (i < page) : (i += 64) acc |= p[i..][0..64].*;
    return @reduce(.Or, acc) == 0;
}

test "pack and unpack: zero pages, stored, deflated" {
    const gpa = std.testing.allocator;
    var z: Zip = .{};
    defer z.deinit(gpa);
    var src: [6 * page]u8 = @splat(0);
    for (src[page .. 2 * page], 0..) |*b, i| b.* = @truncate(i % 7);
    var rng = std.Random.DefaultPrng.init(9);
    rng.random().bytes(src[4 * page .. 5 * page]);
    for ([_]bool{ false, true }) |deflate| {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(gpa);
        try pack(gpa, &src, deflate, &z, &out);
        try std.testing.expectEqual(0b01_0010, out.items[0]);
        try std.testing.expectEqual(if (deflate) codec_deflate else codec_stored, out.items[1]);
        var back: [6 * page]u8 = @splat(0xaa);
        const map = try unpack(gpa, out.items, &back, &z);
        try std.testing.expectEqualSlices(u8, &src, &back);
        try std.testing.expectEqual(0b01_0010, map[0]);
    }
    var bad: [8]u8 = .{ 1, 7, 0, 0, 0, 0, 0, 0 };
    var o: [page]u8 = undefined;
    try std.testing.expectError(error.BadData, unpack(gpa, &bad, &o, &z));
}

test "unpack of random bytes: errors or pages, never a crash" {
    const gpa = std.testing.allocator;
    var z: Zip = .{};
    defer z.deinit(gpa);
    var rng = std.Random.DefaultPrng.init(4);
    const r = rng.random();
    var buf: [600]u8 = undefined;
    var out: [8 * page]u8 = undefined;
    for (0..5000) |_| {
        const n = r.uintLessThan(usize, buf.len);
        r.bytes(buf[0..n]);
        if (n > 1) buf[1] = r.uintLessThan(u8, 3);
        _ = unpack(gpa, buf[0..n], out[0 .. page * (1 + r.uintLessThan(usize, 8))], &z) catch {};
    }
}
