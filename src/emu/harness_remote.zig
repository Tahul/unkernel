// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The harness's remote core (`kwemu-harness --remote HOST:PORT`): guest
//! user code runs on a kwnode, the harness stays home and keeps every
//! page, its syscalls and its faults (node/PROTOCOL.md, RUN and EVENT).
//!
//! Home tracks which pages the node holds. A fault the node cannot answer
//! comes back as KW_EV_FAULT; the harness handles it as always, and the
//! next RUN carries the page and up to `prefetch` valid neighbours in its
//! aligned block. Page-table changes become invalidations, the kernel's
//! writes to held pages become pushes, and every EVENT's dirty pages are
//! applied before the harness looks at memory.

const std = @import("std");
const kw = @import("kw_h");
const proto = @import("kwnode_proto");
const harness = @import("harness.zig");

const page = harness.page;
/// Largest readahead window (keeps a RUN well inside proto.max_frame).
const max_window: u64 = 1024 * page;

comptime {
    std.debug.assert(@sizeOf(kw.struct_kw_regs) == proto.regs_size);
}

pub const Stats = struct {
    round_trips: u64 = 0,
    wait_ns: u64 = 0,
    pages_sent: u64 = 0,
    zero_pages: u64 = 0,
    pushes: u64 = 0,
    invalidations: u64 = 0,
    dirty_pages: u64 = 0,
    misses: u64 = 0,
};

pub const Client = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    conn: proto.Conn,
    out: proto.Builder,
    held: std.AutoHashMapUnmanaged(u64, void) = .empty,
    push: std.AutoHashMapUnmanaged(u64, void) = .empty,
    inval: std.ArrayList([2]u64) = .empty,
    fault_va: ?u64 = null,
    /// Neighbours sent with a missing page (its aligned block of 2^k pages).
    prefetch: u32 = 16,
    /// Readahead: a miss right past the last window doubles the window.
    window: u64 = 0,
    next_seq: u64 = 0,
    stats: Stats = .{},
    offer_name: []const u8 = "",

    pub fn connect(c: *Client, gpa: std.mem.Allocator, io: std.Io, host_port: []const u8, token: []const u8, ram: u64, rbuf: []u8, wbuf: []u8) !void {
        const colon = std.mem.lastIndexOfScalar(u8, host_port, ':') orelse return error.BadAddress;
        const port = try std.fmt.parseInt(u16, host_port[colon + 1 ..], 10);
        const addr = try std.Io.net.IpAddress.resolve(io, host_port[0..colon], port);
        const stream = try addr.connect(io, .{ .mode = .stream });
        c.* = .{ .gpa = gpa, .io = io, .conn = undefined, .out = try proto.Builder.init(gpa, .hello, 0) };
        c.conn.init(io, stream, rbuf, wbuf);
        try c.conn.writer.interface.writeAll(proto.raw_magic);

        try c.out.int(u16, proto.version);
        try c.out.str(token);
        try c.out.str("kwemu-harness");
        try c.conn.send(c.out.list.items);
        var f = try c.conn.recv();
        try expect(f, .offer);
        var cur: proto.Cursor = .{ .buf = f[4..] };
        _ = try cur.int(u16);
        const cores = try cur.int(u16);
        _ = try cur.int(u32);
        const offered_ram = try cur.int(u64);
        c.offer_name = try gpa.dupe(u8, try cur.str());
        if (cores == 0) return error.NoCores;

        try c.out.reset(.lease, 0);
        try c.out.int(u16, 1);
        try c.out.int(u64, @min(ram, offered_ram));
        try c.conn.send(c.out.list.items);
        f = try c.conn.recv();
        try expect(f, .leased);
    }

    fn expect(f: []const u8, t: proto.Type) !void {
        const h = try proto.header(f);
        if (h.t == .err) {
            var cur: proto.Cursor = .{ .buf = f[4..] };
            const code = cur.int(u16) catch 0;
            const msg = cur.str() catch "";
            std.log.err("kwnode: error {d}: {s}", .{ code, msg });
            return error.NodeRefused;
        }
        if (h.t != t) return error.UnexpectedMessage;
    }

    pub fn remote(c: *Client) harness.Remote {
        return .{ .ctx = c, .run = runThunk, .invalidate = invalidateThunk, .wrote = wroteThunk };
    }

    fn invalidateThunk(ctx: *anyopaque, start: u64, end: u64) void {
        const c: *Client = @ptrCast(@alignCast(ctx));
        var any = false;
        var va = start & ~(page - 1);
        // Large ranges (a fresh 8 MiB stack) are mostly pages never sent.
        if ((end - va) / page > c.held.count()) {
            var it = c.held.keyIterator();
            while (it.next()) |k| if (k.* >= start and k.* < end) {
                any = true;
                break;
            };
            if (any) {
                var doomed: std.ArrayList(u64) = .empty;
                defer doomed.deinit(c.gpa);
                var it2 = c.held.keyIterator();
                while (it2.next()) |k| if (k.* >= start and k.* < end) doomed.append(c.gpa, k.*) catch {};
                for (doomed.items) |d| {
                    _ = c.held.remove(d);
                    _ = c.push.remove(d);
                }
            }
        } else while (va < end) : (va += page) {
            if (c.held.remove(va)) any = true;
            _ = c.push.remove(va);
        }
        if (!any) return;
        c.inval.append(c.gpa, .{ start, end }) catch @panic("oom");
        c.stats.invalidations += 1;
    }

    fn wroteThunk(ctx: *anyopaque, va: u64) void {
        const c: *Client = @ptrCast(@alignCast(ctx));
        if (c.held.contains(va)) c.push.put(c.gpa, va, {}) catch @panic("oom");
    }

    fn perm(pte: u64) u8 {
        var p: u8 = 0;
        if (pte & harness.pte_r != 0) p |= proto.perm_r;
        if (pte & harness.pte_w != 0) p |= proto.perm_w;
        if (pte & harness.pte_x != 0) p |= proto.perm_x;
        return p;
    }

    /// Appends the page at `va` if home has it mapped for user mode, or
    /// reserved and not yet populated (a zero page; home allocates it only
    /// if it comes back dirty).
    fn addPage(c: *Client, m: *harness.Machine, va: u64, n: *u32) !void {
        const s = m.slot(va, false) orelse return;
        const pte = s.*;
        if (pte & harness.pte_v == 0 and pte & harness.pte_resv != 0) {
            try c.out.int(u64, va);
            try c.out.int(u8, perm(pte));
            try c.out.int(u8, @intFromEnum(proto.Enc.zero));
            try c.held.put(c.gpa, va, {});
            c.stats.pages_sent += 1;
            c.stats.zero_pages += 1;
            n.* += 1;
            return;
        }
        if (pte & (harness.pte_v | harness.pte_u) != (harness.pte_v | harness.pte_u)) return;
        const data: *const [4096]u8 = @ptrCast(m.hostPtr(((pte >> 10) & ((1 << 44) - 1)) << 12));
        try c.out.int(u64, va);
        try c.out.int(u8, perm(pte));
        const at = c.out.len();
        try c.out.page(data, null);
        if (c.out.list.items[at] == @intFromEnum(proto.Enc.zero)) c.stats.zero_pages += 1;
        try c.held.put(c.gpa, va, {});
        c.stats.pages_sent += 1;
        n.* += 1;
    }

    fn runThunk(ctx: *anyopaque, m: *harness.Machine, budget: u64) u32 {
        _ = budget; // the node runs until an event home must see
        const c: *Client = @ptrCast(@alignCast(ctx));
        return c.run(m) catch |e| {
            std.log.err("kwnode: {s}", .{@errorName(e)});
            m.exit_code = 125;
            return kw.KW_EV_BUDGET;
        };
    }

    fn run(c: *Client, m: *harness.Machine) !u32 {
        try c.out.reset(.run, 0);
        try c.out.int(u64, m.root);
        try c.out.int(u64, 0); // quantum: no ticks needed here
        try c.out.int(u32, 0); // flags: the node keeps its pages (home tells it what changed)
        try c.out.bytes(std.mem.asBytes(&m.regs));
        try c.out.int(u32, @intCast(c.inval.items.len));
        const n_at = c.out.len();
        try c.out.int(u32, 0);
        for (c.inval.items) |r| {
            try c.out.int(u64, r[0]);
            try c.out.int(u64, r[1]);
        }
        c.inval.clearRetainingCapacity();
        var n: u32 = 0;
        var pit = c.push.keyIterator();
        while (pit.next()) |va| {
            _ = c.held.remove(va.*);
            try c.addPage(m, va.*, &n);
            c.stats.pushes += 1;
        }
        c.push.clearRetainingCapacity();
        if (c.fault_va) |fva| {
            c.stats.misses += 1;
            const base = @as(u64, @max(c.prefetch, 1)) * page;
            var first = fva - fva % base;
            var span = base;
            if (fva == c.next_seq) {
                c.window = @min(@max(c.window * 2, base * 2), max_window);
                first = fva;
                span = c.window;
            } else c.window = base;
            c.next_seq = first + span;
            // The faulting page first, then its block.
            if (!c.held.contains(fva)) try c.addPage(m, fva, &n);
            var va = first;
            while (va < first + span) : (va += page) {
                if (va != fva and !c.held.contains(va)) try c.addPage(m, va, &n);
            }
            c.fault_va = null;
        }
        c.out.patch32(n_at, n);

        const t0 = std.Io.Clock.awake.now(c.io).toNanoseconds();
        try c.conn.send(c.out.list.items);
        // DIRTY frames (a large write-back in parts) come before the EVENT.
        var f = try c.conn.recv();
        while ((try proto.header(f)).t == .dirty) {
            var dc: proto.Cursor = .{ .buf = f[4..] };
            try applyDirty(m, &dc, &c.stats);
            f = try c.conn.recv();
        }
        c.stats.wait_ns += @intCast(std.Io.Clock.awake.now(c.io).toNanoseconds() - t0);
        c.stats.round_trips += 1;
        try expect(f, .event);
        var cur: proto.Cursor = .{ .buf = f[4..] };
        const kind = try cur.int(u32);
        m.cpu.ev.kind = kind;
        m.cpu.ev.access = try cur.int(u32);
        m.cpu.ev.addr = try cur.int(u64);
        m.cpu.ev.insn = try cur.int(u64);
        m.cpu.icount += try cur.int(u64);
        @memcpy(std.mem.asBytes(&m.regs), try cur.take(proto.regs_size));
        try applyDirty(m, &cur, &c.stats);
        if (kind == kw.KW_EV_FAULT) c.fault_va = m.cpu.ev.addr & ~(page - 1);
        return kind;
    }

    /// `u32 n, pages`: pages the node wrote, into home's frames.
    fn applyDirty(m: *harness.Machine, cur: *proto.Cursor, stats: *Stats) !void {
        const n_dirty = try cur.int(u32);
        for (0..n_dirty) |_| {
            const va = try cur.int(u64);
            const s = m.slot(va, false) orelse return error.DirtyPageUnmapped;
            if (s.* & harness.pte_v == 0) {
                if (s.* & harness.pte_resv == 0) return error.DirtyPageUnmapped;
                m.populate(s); // a zero page the node wrote
            }
            const data: *[4096]u8 = @ptrCast(m.hostPtr(((s.* >> 10) & ((1 << 44) - 1)) << 12));
            try cur.page(data);
            s.* |= harness.pte_a | harness.pte_d;
        }
        stats.dirty_pages += n_dirty;
    }

    pub fn printStats(c: *Client, m: *harness.Machine) void {
        var buf: [512]u8 = undefined;
        const s = c.stats;
        const line = std.fmt.bufPrint(&buf, "[remote] node={s} round_trips={d} wait={d}ms up={d}KiB down={d}KiB pages_sent={d} (zero {d}) misses={d} pushes={d} invalidations={d} dirty={d} syscalls={d}\n", .{
            c.offer_name,                s.round_trips, s.wait_ns / std.time.ns_per_ms, c.conn.bytes_out >> 10, c.conn.bytes_in >> 10,
            s.pages_sent,                s.zero_pages,  s.misses,                       s.pushes,               s.invalidations,
            s.dirty_pages,               m.stats.syscalls,
        }) catch return;
        m.host.write(2, line);
    }
};
