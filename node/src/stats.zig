// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! STATS (node/PROTOCOL.md, Statistics): frames counted by type and
//! direction, and the STATS_REPLY's JSON.
//!
//! Threads: a connection's counters are added to by every thread that sends
//! on it or receives (relaxed atomics: two per frame); `write` reads them
//! under the lease table's mutex, which also keeps the connections and
//! leases it walks alive.

const std = @import("std");
const machine = @import("machine.zig");
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const lease = @import("lease.zig");

/// Frames by type, each way: how many and their bytes, header included.
pub const Traffic = struct {
    n: [2][256]u64 = @splat(@splat(0)),
    bytes: [2][256]u64 = @splat(@splat(0)),

    pub const in = 0;
    pub const out = 1;

    /// Any thread.
    pub fn count(t: *Traffic, dir: u1, frame: []const u8) void {
        if (frame.len == 0) return;
        _ = @atomicRmw(u64, &t.n[dir][frame[0]], .Add, 1, .monotonic);
        _ = @atomicRmw(u64, &t.bytes[dir][frame[0]], .Add, frame.len, .monotonic);
    }

    pub fn merge(d: *Traffic, x: *const Traffic) void {
        for (0..2) |dir| for (0..256) |k| {
            d.n[dir][k] += @atomicLoad(u64, &x.n[dir][k], .monotonic);
            d.bytes[dir][k] += @atomicLoad(u64, &x.bytes[dir][k], .monotonic);
        };
    }
};

/// The wire names of the frame types.
const type_names: [256]?[]const u8 = blk: {
    var names: [256]?[]const u8 = @splat(null);
    for (std.enums.values(proto.Type)) |t| {
        const tag = if (t == .err) "error" else @tagName(t);
        var upper: [tag.len]u8 = undefined;
        _ = std.ascii.upperString(&upper, tag);
        const final = upper;
        names[@intFromEnum(t)] = &final;
    }
    break :blk names;
};

fn writeTypes(w: *std.Io.Writer, t: *const Traffic) !void {
    try w.writeByte('{');
    var first = true;
    for (0..256) |k| {
        const in = t.n[Traffic.in][k];
        const out = t.n[Traffic.out][k];
        if (in == 0 and out == 0) continue;
        if (!first) try w.writeByte(',');
        first = false;
        if (type_names[k]) |name| try w.print("\"{s}\"", .{name}) else try w.print("\"0x{x:0>2}\"", .{k});
        try w.print(":{{\"in\":{d},\"in_bytes\":{d},\"out\":{d},\"out_bytes\":{d}}}", .{ in, t.bytes[Traffic.in][k], out, t.bytes[Traffic.out][k] });
    }
    try w.writeByte('}');
}

fn writeCores(w: *std.Io.Writer, cs: *const [lease.max_cores]exec.Stats) !void {
    try w.writeByte('[');
    var first = true;
    for (cs, 0..) |st, k| if (st.runs != 0) {
        if (!first) try w.writeByte(',');
        first = false;
        const ev = st.kinds();
        try w.print("{{\"core\":{d},\"runs\":{d},\"exec_ns\":{d},\"pages_in\":{d},\"dirty_out\":{d},\"dirty_bytes\":{d},", .{ k, st.runs, st.exec_ns, st.pages_in, st.dirty_out, st.dirty_bytes });
        try w.print("\"events\":{{\"syscall\":{d},\"fault\":{d},\"tick\":{d},\"interrupt\":{d},\"other\":{d}}}}}", .{
            ev.syscall, ev.fault, ev.tick, ev.interrupt, ev.other,
        });
    };
    try w.writeByte(']');
}

/// What the machine has now (STATS' `machine`): machine.probe() and cpuTicks().
pub const Now = struct { m: machine.Machine, ticks: ?machine.Ticks };

/// The STATS_REPLY's JSON: the machine now, the node's totals, each active
/// lease's frames and its cores' work.
pub fn write(w: *std.Io.Writer, table: *lease.Table, uptime_ns: i96, now: Now) !void {
    table.mutex.lockUncancelable(table.io);
    defer table.mutex.unlock(table.io);
    try w.print("{{\"uptime_ms\":{d},\"machine\":{{\"cpus\":{d},\"mem_total\":{d},\"mem_available\":{d}", .{
        @divTrunc(uptime_ns, std.time.ns_per_ms), now.m.cpus, now.m.mem_total, now.m.mem_available,
    });
    if (now.ticks) |t| try w.print(",\"cpu_busy\":{d},\"cpu_total\":{d}", .{ t.busy, t.total });
    try w.writeAll("},\"total\":");
    var t = table.retired;
    var it = table.live;
    while (it) |x| : (it = x.next_live) t.merge(&x.traffic);
    try writeTypes(w, &t);
    try w.writeAll(",\"leases\":[");
    var first = true;
    for (&table.slots) |*l| if (l.active and !l.ended) {
        if (!first) try w.writeByte(',');
        first = false;
        try w.print("{{\"id\":{d},\"cores\":{d},\"ram\":{d},\"sessions\":{d},\"types\":", .{ l.id, l.cores, l.ram, l.sessions });
        t = l.traffic;
        var cs = l.core_stats;
        var m = l.members;
        while (m) |x| : (m = x.next_member) {
            t.merge(&x.traffic);
            x.mergeCores(&cs);
        }
        try writeTypes(w, &t);
        try w.writeAll(",\"cores_stats\":");
        try writeCores(w, &cs);
        try w.writeByte('}');
    };
    try w.writeAll("]}");
}

test "frame types by name, unknown ones in hex" {
    var t: Traffic = .{};
    t.count(Traffic.in, &.{ @intFromEnum(proto.Type.run), 0, 0, 0, 1, 2 });
    t.count(Traffic.out, &.{ @intFromEnum(proto.Type.err), 0, 0, 0 });
    t.count(Traffic.in, &.{0xee});
    t.count(Traffic.in, &.{});
    var buf: [512]u8 = undefined;
    var w: std.Io.Writer = .fixed(&buf);
    try writeTypes(&w, &t);
    try std.testing.expectEqualStrings(
        \\{"ERROR":{"in":0,"in_bytes":0,"out":1,"out_bytes":4},"RUN":{"in":1,"in_bytes":6,"out":0,"out_bytes":0},"0xee":{"in":1,"in_bytes":1,"out":0,"out_bytes":0}}
    , w.buffered());
}
