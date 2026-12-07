// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! What this machine can give: its CPUs and memory, within its cgroup's
//! limits (cgroup v2 cpu.max, memory.max) when it runs in a container.
//! Read once at start, on the main thread.

const std = @import("std");

pub const Machine = struct {
    cpus: usize,
    /// Bytes; 0 if unknown.
    mem_total: u64 = 0,
    mem_available: u64 = 0,
};

pub fn probe(io: std.Io, gpa: std.mem.Allocator) Machine {
    var m: Machine = .{ .cpus = std.Thread.getCpuCount() catch 1 };
    if (readSmall(io, gpa, "/proc/meminfo")) |t| {
        defer gpa.free(t);
        meminfo(t, &m);
    }
    if (readSmall(io, gpa, "/sys/fs/cgroup/memory.max")) |t| {
        defer gpa.free(t);
        memoryMax(t, &m);
    }
    if (readSmall(io, gpa, "/sys/fs/cgroup/cpu.max")) |t| {
        defer gpa.free(t);
        cpuMax(t, &m);
    }
    return m;
}

/// A small procfs or cgroupfs file (their sizes read 0, so streamed).
fn readSmall(io: std.Io, gpa: std.mem.Allocator, path: []const u8) ?[]u8 {
    const f = std.Io.Dir.cwd().openFile(io, path, .{}) catch return null;
    defer f.close(io);
    var buf: [4096]u8 = undefined;
    var r = f.readerStreaming(io, &buf);
    return r.interface.allocRemaining(gpa, .limited(1 << 16)) catch null;
}

fn meminfo(text: []const u8, m: *Machine) void {
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |line| {
        if (kib(line, "MemTotal:")) |v| m.mem_total = v;
        if (kib(line, "MemAvailable:")) |v| m.mem_available = v;
    }
}

/// `key  N kB` in bytes.
fn kib(line: []const u8, key: []const u8) ?u64 {
    if (!std.mem.startsWith(u8, line, key)) return null;
    var t = std.mem.tokenizeAny(u8, line[key.len..], " \t");
    const n = std.fmt.parseInt(u64, t.next() orelse return null, 10) catch return null;
    return std.math.mul(u64, n, 1024) catch null;
}

/// memory.max: bytes, or "max".
fn memoryMax(text: []const u8, m: *Machine) void {
    const lim = std.fmt.parseInt(u64, std.mem.trim(u8, text, " \n"), 10) catch return;
    if (m.mem_total == 0 or lim < m.mem_total) m.mem_total = lim;
    if (m.mem_available == 0 or lim < m.mem_available) m.mem_available = lim;
}

/// cpu.max: "QUOTA PERIOD", QUOTA "max" without a limit.
fn cpuMax(text: []const u8, m: *Machine) void {
    var it = std.mem.tokenizeAny(u8, text, " \n");
    const quota = std.fmt.parseInt(u64, it.next() orelse return, 10) catch return;
    const period = std.fmt.parseInt(u64, it.next() orelse return, 10) catch return;
    if (quota != 0 and period != 0) m.cpus = @max(1, @min(m.cpus, quota / period));
}

test "meminfo and cgroup limits" {
    var m: Machine = .{ .cpus = 8 };
    meminfo("MemTotal:       16000000 kB\nMemFree:  1 kB\nMemAvailable:    8000000 kB\n", &m);
    try std.testing.expectEqual(16000000 * 1024, m.mem_total);
    try std.testing.expectEqual(8000000 * 1024, m.mem_available);
    memoryMax("max\n", &m);
    try std.testing.expectEqual(16000000 * 1024, m.mem_total);
    memoryMax("4294967296\n", &m);
    try std.testing.expectEqual(4 << 30, m.mem_total);
    try std.testing.expectEqual(4 << 30, m.mem_available);
    cpuMax("max 100000\n", &m);
    try std.testing.expectEqual(8, m.cpus);
    cpuMax("250000 100000\n", &m);
    try std.testing.expectEqual(2, m.cpus);
    cpuMax("50000 100000\n", &m);
    try std.testing.expectEqual(1, m.cpus);
    // Garbage changes nothing (and never overflows).
    meminfo("MemTotal: 99999999999999999999 kB\nMemTotal: x\n", &m);
    try std.testing.expectEqual(4 << 30, m.mem_total);
    cpuMax("", &m);
    memoryMax("-1", &m);
    try std.testing.expectEqual(1, m.cpus);
}
