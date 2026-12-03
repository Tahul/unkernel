// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A lease's swap store (node/PROTOCOL.md, BLK_*): a sparse disk of 4 KiB
//! pages in this machine's memory, which the guest uses as swap (the
//! cold tier of its memory). Pages never written read as zeros and cost
//! nothing; a written page of zeros is freed.

const std = @import("std");
const proto = @import("proto.zig");

const page = proto.page_size;

pub const Store = struct {
    gpa: std.mem.Allocator,
    size: u64,
    pages: std.AutoHashMapUnmanaged(u64, *[page]u8) = .empty,
    max_pages: u64,

    pub fn init(gpa: std.mem.Allocator, size: u64) Store {
        return .{ .gpa = gpa, .size = size, .max_pages = size / page };
    }

    pub fn deinit(s: *Store) void {
        var it = s.pages.valueIterator();
        while (it.next()) |p| s.gpa.destroy(p.*);
        s.pages.deinit(s.gpa);
    }

    pub fn used(s: *const Store) u64 {
        return @as(u64, s.pages.count()) * page;
    }

    fn get(s: *Store, idx: u64) ?*[page]u8 {
        return s.pages.get(idx);
    }

    /// Reads [off, off + out.len).
    pub fn read(s: *Store, off: u64, out: []u8) !void {
        if (off + out.len > s.size) return error.OutOfRange;
        var done: usize = 0;
        while (done < out.len) {
            const at = off + done;
            const in_page: usize = @intCast(at % page);
            const n = @min(page - in_page, out.len - done);
            if (s.get(at / page)) |p| @memcpy(out[done..][0..n], p[in_page..][0..n]) else @memset(out[done..][0..n], 0);
            done += n;
        }
    }

    /// Writes [off, off + data.len).
    pub fn write(s: *Store, off: u64, data: []const u8) !void {
        if (off + data.len > s.size) return error.OutOfRange;
        var done: usize = 0;
        while (done < data.len) {
            const at = off + done;
            const idx = at / page;
            const in_page: usize = @intCast(at % page);
            const n = @min(page - in_page, data.len - done);
            const chunk = data[done..][0..n];
            if (s.get(idx)) |p| {
                @memcpy(p[in_page..][0..n], chunk);
                if (std.mem.allEqual(u8, p, 0)) s.free(idx);
            } else if (!std.mem.allEqual(u8, chunk, 0)) {
                const p = try s.gpa.create([page]u8);
                @memset(p, 0);
                @memcpy(p[in_page..][0..n], chunk);
                try s.pages.put(s.gpa, idx, p);
            }
            done += n;
        }
    }

    fn free(s: *Store, idx: u64) void {
        if (s.pages.fetchRemove(idx)) |kv| s.gpa.destroy(kv.value);
    }

    /// Frees the pages wholly inside [off, off + len).
    pub fn discard(s: *Store, off: u64, len: u64) void {
        var idx = (off + page - 1) / page;
        while ((idx + 1) * page <= off + len) : (idx += 1) s.free(idx);
    }
};

test "sparse reads, writes, zero pages and discard" {
    var s = Store.init(std.testing.allocator, 1 << 20);
    defer s.deinit();
    var buf: [10000]u8 = undefined;
    try s.read(100, &buf);
    try std.testing.expect(std.mem.allEqual(u8, &buf, 0));
    try s.write(4000, "hello across a page");
    try std.testing.expectEqual(2 * page, s.used());
    try s.read(4000, buf[0..19]);
    try std.testing.expectEqualStrings("hello across a page", buf[0..19]);
    try s.write(4000, &([_]u8{0} ** 19));
    try std.testing.expectEqual(0, s.used());
    try s.write(8192, "x");
    s.discard(8192, page);
    try std.testing.expectEqual(0, s.used());
    try std.testing.expectError(error.OutOfRange, s.write(1 << 20, "y"));
}
