// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A lease's swap store (node/PROTOCOL.md, BLK_*): a sparse disk of 4 KiB
//! pages in this machine's memory, which the guest uses as swap (the
//! cold tier of its memory). The disk is one mapping, committed page by
//! page as it is written (an allocation per page cost an mmap and a
//! munmap). Pages never written read as zeros and cost nothing; a written
//! page of zeros, or a discarded one, is given back.
//!
//! BLK_READZ and BLK_WRITEZ carry pages packed: a bitmap of the non-zero
//! pages (bit i of byte i / 8: page i), a codec byte, then those pages
//! stored or as one deflate-raw stream. Zero pages cost a bit.
//!
//! Not thread-safe: its lease's store_mutex is held around every call
//! (lease.zig).

const std = @import("std");
const builtin = @import("builtin");
const flate = std.compress.flate;
const proto = @import("proto.zig");

const page = proto.page_size;

/// The most bytes a packed read or write covers: what a frame holds raw
/// (the decompression buffer, kept between requests, is never larger).
pub const max_packed: usize = proto.max_frame - 64;

pub const codec_stored: u8 = 0;
pub const codec_deflate: u8 = 1;

/// The compressor (about 224 KiB, kept between requests) and its window.
const Zip = struct {
    c: flate.Compress,
    out: std.Io.Writer,
    window: [flate.max_window_len]u8,
    scratch: std.ArrayList(u8) = .empty,
};

pub const Store = struct {
    gpa: std.mem.Allocator,
    /// Bytes, a multiple of the page size.
    size: u64,
    map: []align(std.heap.page_size_min) u8,
    /// Bit i: page i holds data (not all zeros).
    present: std.DynamicBitSetUnmanaged,
    n_present: u64 = 0,
    zip: ?*Zip = null,

    pub fn init(gpa: std.mem.Allocator, size: u64) !Store {
        const len = std.mem.alignBackward(usize, @intCast(size), page);
        const map = try std.posix.mmap(null, len, .{ .READ = true, .WRITE = true }, .{ .TYPE = .PRIVATE, .ANONYMOUS = true, .NORESERVE = true }, -1, 0);
        errdefer std.posix.munmap(map);
        return .{ .gpa = gpa, .size = len, .map = map, .present = try .initEmpty(gpa, len / page) };
    }

    pub fn deinit(s: *Store) void {
        std.posix.munmap(s.map);
        s.present.deinit(s.gpa);
        if (s.zip) |z| {
            z.scratch.deinit(s.gpa);
            s.gpa.destroy(z);
        }
    }

    fn getZip(s: *Store) !*Zip {
        if (s.zip) |z| return z;
        const z = try s.gpa.create(Zip);
        z.scratch = .empty;
        s.zip = z;
        return z;
    }

    fn check(s: *const Store, off: u64, len: u64) !void {
        if (off > s.size or len > s.size - off) return error.OutOfRange;
    }

    /// Appends [off, off + len) packed to `out`; both page-aligned.
    pub fn readPacked(s: *Store, off: u64, len: u32, out: *std.ArrayList(u8), gpa: std.mem.Allocator) !void {
        if (off % page != 0 or len % page != 0) return error.Unaligned;
        if (len > max_packed) return error.TooLarge;
        try s.check(off, len);
        const n = len / page;
        const map_at = out.items.len;
        try out.appendNTimes(gpa, 0, (n + 7) / 8);
        const codec_at = out.items.len;
        try out.append(gpa, codec_stored);
        var k: usize = 0;
        for (0..n) |i| if (s.get(off / page + i) != null) {
            out.items[map_at + i / 8] |= @as(u8, 1) << @intCast(i % 8);
            k += 1;
        };
        if (k == 0) return;
        const data_at = out.items.len;
        try out.ensureUnusedCapacity(gpa, k * page);
        compress: {
            if (k * page < 256) break :compress;
            const z = try s.getZip();
            z.out = .fixed(out.unusedCapacitySlice()[0 .. k * page - 1]);
            z.c = flate.Compress.init(&z.out, &z.window, .raw, .fastest) catch break :compress;
            for (0..n) |i| if (s.get(off / page + i)) |p| z.c.writer.writeAll(p) catch break :compress;
            z.c.finish() catch break :compress;
            out.items.len += z.out.end;
            out.items[codec_at] = codec_deflate;
            return;
        }
        out.items.len = data_at;
        for (0..n) |i| if (s.get(off / page + i)) |p| out.appendSliceAssumeCapacity(p);
    }

    /// Writes `len` bytes at `off` from `packed` (readPacked's format).
    pub fn writePacked(s: *Store, off: u64, len: u32, packed_: []const u8) !void {
        if (off % page != 0 or len % page != 0) return error.Unaligned;
        if (len > max_packed) return error.TooLarge;
        try s.check(off, len);
        const n = len / page;
        const map_len = (n + 7) / 8;
        if (packed_.len < map_len + 1) return error.Truncated;
        const map = packed_[0..map_len];
        var k: usize = 0;
        for (0..n) |i| k += (map[i / 8] >> @intCast(i % 8)) & 1;
        const body = packed_[map_len + 1 ..];
        const pages: []const u8 = switch (packed_[map_len]) {
            codec_stored => body,
            codec_deflate => blk: {
                const z = try s.getZip();
                try z.scratch.resize(s.gpa, k * page);
                var in: std.Io.Reader = .fixed(body);
                var w: std.Io.Writer = .fixed(z.scratch.items);
                var d: flate.Decompress = .init(&in, .raw, &.{});
                const got = d.reader.streamRemaining(&w) catch return error.BadData;
                break :blk z.scratch.items[0..got];
            },
            else => return error.BadData,
        };
        if (pages.len != k * page) return error.BadData;
        const zero: [page]u8 = @splat(0);
        var at: usize = 0;
        for (0..n) |i| {
            const nz = (map[i / 8] >> @intCast(i % 8)) & 1 != 0;
            try s.write(off + i * page, if (nz) pages[at..][0..page] else &zero);
            if (nz) at += page;
        }
    }

    pub fn used(s: *const Store) u64 {
        return s.n_present * page;
    }

    fn get(s: *Store, idx: u64) ?*[page]u8 {
        return if (s.present.isSet(@intCast(idx))) s.pageAt(idx) else null;
    }

    fn pageAt(s: *Store, idx: u64) *[page]u8 {
        return s.map[@intCast(idx * page)..][0..page];
    }

    /// Reads [off, off + out.len); a page never written reads as zeros.
    pub fn read(s: *Store, off: u64, out: []u8) !void {
        try s.check(off, out.len);
        @memcpy(out, s.map[@intCast(off)..][0..out.len]);
    }

    /// Writes [off, off + data.len).
    pub fn write(s: *Store, off: u64, data: []const u8) !void {
        try s.check(off, data.len);
        var done: usize = 0;
        while (done < data.len) {
            const at = off + done;
            const idx = at / page;
            const in_page: usize = @intCast(at % page);
            const n = @min(page - in_page, data.len - done);
            const chunk = data[done..][0..n];
            done += n;
            const was = s.present.isSet(@intCast(idx));
            // Zeros on a page that holds none: nothing to commit.
            if (!was and std.mem.allEqual(u8, chunk, 0)) continue;
            const p = s.pageAt(idx);
            @memcpy(p[in_page..][0..n], chunk);
            if (std.mem.allEqual(u8, p, 0)) {
                s.free(idx, 1);
            } else if (!was) {
                s.present.set(@intCast(idx));
                s.n_present += 1;
            }
        }
    }

    /// Gives back `n` pages from `idx` (they read as zeros again).
    fn free(s: *Store, idx: u64, n: u64) void {
        for (idx..idx + n) |i| if (s.present.isSet(i)) {
            s.present.unset(i);
            s.n_present -= 1;
        };
        const p = s.map[@intCast(idx * page)..][0..@intCast(n * page)];
        if (builtin.os.tag.isDarwin()) {
            // macOS's DONTNEED keeps the bytes (pages read as zeros only on
            // Linux): zeroed here, and the host's 16 KiB pages wholly inside
            // given back (FREE_REUSABLE: they read zeros or these zeros).
            @memset(p, 0);
            const host = std.heap.pageSize();
            const a = std.mem.alignForward(usize, @intFromPtr(p.ptr), host);
            const e = std.mem.alignBackward(usize, @intFromPtr(p.ptr) + p.len, host);
            if (e > a) std.posix.madvise(@ptrFromInt(a), e - a, std.c.MADV.FREE_REUSABLE) catch {};
            return;
        }
        std.posix.madvise(@alignCast(p.ptr), p.len, std.posix.MADV.DONTNEED) catch @memset(p, 0);
    }

    /// Frees the pages wholly inside [off, off + len).
    pub fn discard(s: *Store, off: u64, len: u64) void {
        const end = @min(off +| len, s.size) / page;
        const first = std.math.divCeil(u64, @min(off, s.size), page) catch unreachable;
        if (end > first) s.free(first, end - first);
    }
};

test "sparse reads, writes, zero pages and discard" {
    var s = try Store.init(std.testing.allocator, 1 << 20);
    defer s.deinit();
    var buf: [10000]u8 = undefined;
    try s.read(100, &buf);
    try std.testing.expect(std.mem.allEqual(u8, &buf, 0));
    try s.write(4090, "hello across a page");
    try std.testing.expectEqual(2 * page, s.used());
    try s.read(4090, buf[0..19]);
    try std.testing.expectEqualStrings("hello across a page", buf[0..19]);
    try s.write(4090, &([_]u8{0} ** 19));
    try std.testing.expectEqual(0, s.used());
    try s.write(8192, "x");
    s.discard(8192, page);
    try std.testing.expectEqual(0, s.used());
    try std.testing.expectError(error.OutOfRange, s.write(1 << 20, "y"));
    // Ranges that wrap around are out of range, not an overflow.
    try std.testing.expectError(error.OutOfRange, s.write(std.math.maxInt(u64) - 1, "yy"));
    try std.testing.expectError(error.OutOfRange, s.read(std.math.maxInt(u64) - 1, buf[0..2]));
    try s.write(3 * page, "z");
    s.discard(page, std.math.maxInt(u64));
    try std.testing.expectEqual(0, s.used());
    try s.read(3 * page, buf[0..1]);
    try std.testing.expectEqual(0, buf[0]);
}

test "packed reads and writes: zero pages, deflate and stored" {
    const gpa = std.testing.allocator;
    var s = try Store.init(gpa, 1 << 20);
    defer s.deinit();
    var src: [8 * page]u8 = @splat(0);
    for (src[page .. 2 * page], 0..) |*b, i| b.* = @truncate(i % 13);
    var rng = std.Random.DefaultPrng.init(1);
    rng.random().bytes(src[5 * page .. 6 * page]);
    try s.write(0, &src);
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(gpa);
    try s.readPacked(0, src.len, &out, gpa);
    try std.testing.expectEqual(0b0010_0010, out.items[0]);
    try std.testing.expectEqual(codec_deflate, out.items[1]);
    try std.testing.expect(out.items.len < 2 * page);

    var t = try Store.init(gpa, 1 << 20);
    defer t.deinit();
    try t.write(3 * page, "old data, zeroed by the packed write");
    try t.writePacked(0, src.len, out.items);
    try std.testing.expectEqual(2 * page, t.used());
    var back: [8 * page]u8 = undefined;
    try t.read(0, &back);
    try std.testing.expectEqualSlices(u8, &src, &back);

    // Random pages alone do not compress: stored.
    out.clearRetainingCapacity();
    try s.readPacked(5 * page, page, &out, gpa);
    try std.testing.expectEqual(codec_stored, out.items[1]);
    try std.testing.expectEqual(2 + page, out.items.len);
    out.clearRetainingCapacity();
    try s.readPacked(6 * page, 2 * page, &out, gpa);
    try std.testing.expectEqualSlices(u8, &.{ 0, codec_stored }, out.items);
    try std.testing.expectError(error.Unaligned, s.readPacked(1, page, &out, gpa));
}

test "a packed write larger than a frame is refused before any buffer grows" {
    const gpa = std.testing.allocator;
    var s = try Store.init(gpa, 64 << 20);
    defer s.deinit();
    // 32 MiB of non-zero pages claimed, a few bytes of "deflate" sent.
    const len = 32 << 20;
    var body: [len / page / 8 + 1 + 16]u8 = @splat(0xff);
    body[len / page / 8] = codec_deflate;
    try std.testing.expectError(error.TooLarge, s.writePacked(0, len, &body));
    try std.testing.expectEqual(null, s.zip);
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(gpa);
    try std.testing.expectError(error.TooLarge, s.readPacked(0, len, &out, gpa));
}

test "packed writes of random bytes: errors or data, never a crash" {
    const gpa = std.testing.allocator;
    var s = try Store.init(gpa, 1 << 20);
    defer s.deinit();
    var rng = std.Random.DefaultPrng.init(3);
    const r = rng.random();
    var buf: [3 * page]u8 = undefined;
    for (0..3000) |_| {
        const n = r.uintLessThan(usize, buf.len);
        r.bytes(buf[0..n]);
        if (n > 1) buf[1] = r.uintLessThan(u8, 3);
        const len: u32 = @intCast(page * r.uintLessThan(u32, 9));
        s.writePacked(page * r.uintLessThan(u64, 300), len, buf[0..n]) catch {};
    }
    try std.testing.expect(s.used() <= s.size);
}
