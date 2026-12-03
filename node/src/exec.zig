// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A remote core: runs guest user code with kwemu (the native library, the
//! fallback executor) on shadow page tables. Home (the guest's kernel) owns
//! every page; this core holds copies:
//!
//!   * a page it lacks is a plain KW_EV_FAULT in its kwemu: it ends the RUN
//!     and home answers with the page in the next RUN (with neighbours);
//!   * pages arrive with A=1, D=0, so the first write to a writable page
//!     faults here and only here: the core sets D and remembers the page;
//!   * every EVENT carries the pages written since the last one, as XOR
//!     against the copy home has (the pristine copy kept here), so home's
//!     memory is current whenever its kernel code runs;
//!   * RUN carries home's invalidations (unmap, mprotect, TLB flushes) and
//!     the pages home itself wrote that this core holds.
//!
//! node/PROTOCOL.md, RUN and EVENT.

const std = @import("std");
const kw = @import("kw_h");
const proto = @import("proto.zig");

const page: u64 = 4096;
const pa_base: u64 = 0x8000_0000;
const pte_v: u64 = 1 << 0;
const pte_r: u64 = 1 << 1;
const pte_w: u64 = 1 << 2;
const pte_x: u64 = 1 << 3;
const pte_u: u64 = 1 << 4;
const pte_a: u64 = 1 << 6;
const pte_d: u64 = 1 << 7;

const Held = struct { pa: u64, pristine: u64 };

/// Where a core sends the DIRTY frames that come before its EVENT or SYNCED.
pub const Sink = struct {
    ctx: *anyopaque,
    send: *const fn (ctx: *anyopaque, frame: []const u8) anyerror!void,
};

const Space = struct {
    root: u64,
    held: std.AutoHashMapUnmanaged(u64, Held) = .empty,
    dirty: std.ArrayList(u64) = .empty,
};

pub const Stats = struct {
    runs: u64 = 0,
    local_dirty_faults: u64 = 0,
    budget_events: u64 = 0,
    pages_in: u64 = 0,
    pages_dirty: u64 = 0,
    evictions: u64 = 0,
};

pub const Core = struct {
    gpa: std.mem.Allocator,
    mem: []align(4096) u8,
    next_frame: u64 = 0,
    free: std.ArrayList(u64) = .empty,
    cpu: *kw.struct_kw_cpu,
    cpu_block: []align(8) u8,
    regs: kw.struct_kw_regs = std.mem.zeroes(kw.struct_kw_regs),
    spaces: std.AutoHashMapUnmanaged(u64, Space) = .empty,
    cur: ?*Space = null,
    cur_pgd: u64 = 0,
    stats: Stats = .{},
    /// kwemu polls this (cpu.irq_pending): INTERRUPT sets it, a RUN's dispatch clears it.
    irq: u32 = 0,

    /// `ram`: bytes of frames (shadow tables, pages and their pristine copies).
    pub fn init(gpa: std.mem.Allocator, ram: u64) !*Core {
        const c = try gpa.create(Core);
        errdefer gpa.destroy(c);
        const mem = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(4096), @intCast(ram));
        errdefer std.heap.page_allocator.free(mem);
        const blk = try gpa.alignedAlloc(u8, .fromByteUnits(8), kw.KW_CPU_SIZE);
        c.* = .{ .gpa = gpa, .mem = mem, .cpu = @ptrCast(blk.ptr), .cpu_block = blk };
        kw.kw_cpu_init(c.cpu);
        c.cpu.phys_base = @intFromPtr(mem.ptr) -% pa_base;
        c.cpu.irq_pending = &c.irq;
        return c;
    }

    pub fn deinit(c: *Core) void {
        var it = c.spaces.valueIterator();
        while (it.next()) |s| {
            s.held.deinit(c.gpa);
            s.dirty.deinit(c.gpa);
        }
        c.spaces.deinit(c.gpa);
        c.free.deinit(c.gpa);
        std.heap.page_allocator.free(c.mem);
        c.gpa.free(c.cpu_block);
        c.gpa.destroy(c);
    }

    fn allocFrame(c: *Core) ?u64 {
        if (c.free.pop()) |pa| {
            @memset(c.bytes(pa), 0);
            return pa;
        }
        if (c.next_frame + page > c.mem.len) return null;
        const pa = pa_base + c.next_frame;
        c.next_frame += page; // fresh frames are zero (lazily committed)
        return pa;
    }

    fn bytes(c: *Core, pa: u64) *[4096]u8 {
        return @ptrCast(c.mem.ptr + @as(usize, @intCast(pa - pa_base)));
    }

    fn table(c: *Core, pa: u64) *[512]u64 {
        return @ptrCast(@alignCast(c.bytes(pa)));
    }

    fn slot(c: *Core, s: *Space, va: u64, create: bool) !?*u64 {
        var t = s.root;
        var level: u6 = 3;
        while (level > 0) : (level -= 1) {
            const e = &c.table(t)[@intCast((va >> (12 + 9 * level)) & 511)];
            if (e.* & pte_v == 0) {
                if (!create) return null;
                e.* = (((c.allocFrame() orelse return error.OutOfFrames) >> 12) << 10) | pte_v;
            }
            t = (e.* >> 10) << 12;
        }
        return &c.table(t)[@intCast((va >> 12) & 511)];
    }

    fn space(c: *Core, pgd: u64) !*Space {
        if (c.cur) |s| if (c.cur_pgd == pgd) return s;
        const gop = try c.spaces.getOrPut(c.gpa, pgd);
        if (!gop.found_existing) gop.value_ptr.* = .{ .root = c.allocFrame() orelse return error.OutOfFrames };
        c.cur = gop.value_ptr;
        c.cur_pgd = pgd;
        kw.kw_set_pgd(c.cpu, gop.value_ptr.root);
        return gop.value_ptr;
    }

    fn drop(c: *Core, s: *Space, va: u64) void {
        const h = s.held.fetchRemove(va) orelse return;
        // The client syncs before it drops a page it may have left dirty here;
        // never write back a page no longer held.
        for (s.dirty.items, 0..) |d, i| if (d == va) {
            _ = s.dirty.swapRemove(i);
            break;
        };
        if (c.slot(s, va, false) catch null) |e| e.* = 0;
        c.free.append(c.gpa, h.value.pa) catch {};
        c.free.append(c.gpa, h.value.pristine) catch {};
    }

    fn invalidate(c: *Core, s: *Space, start: u64, end: u64) void {
        const pages = (end -| start) / page;
        if (pages <= s.held.count()) {
            var va = start & ~(page - 1);
            while (va < end) : (va += page) c.drop(s, va);
        } else {
            var doomed: std.ArrayList(u64) = .empty;
            defer doomed.deinit(c.gpa);
            var it = s.held.keyIterator();
            while (it.next()) |k| if (k.* >= start and k.* < end) doomed.append(c.gpa, k.*) catch {};
            for (doomed.items) |va| c.drop(s, va);
        }
        kw.kw_flush_tlb_range(c.cpu, start, end);
    }

    /// Out of frames: forget every clean page of every space (home still
    /// has them; it may push some again, which reinstalls them).
    fn evictClean(c: *Core) void {
        c.stats.evictions += 1;
        var it = c.spaces.valueIterator();
        while (it.next()) |s| {
            var doomed: std.ArrayList(u64) = .empty;
            defer doomed.deinit(c.gpa);
            var hit = s.held.keyIterator();
            outer: while (hit.next()) |k| {
                for (s.dirty.items) |d| if (d == k.*) continue :outer;
                doomed.append(c.gpa, k.*) catch {};
            }
            for (doomed.items) |va| c.drop(s, va);
        }
        kw.kw_flush_tlb_all(c.cpu);
    }

    fn install(c: *Core, s: *Space, va: u64, perm: u8, cur: *proto.Cursor) !void {
        const h: Held = if (s.held.get(va)) |h| h else blk: {
            const pa = c.allocFrame() orelse fresh: {
                c.evictClean();
                break :fresh c.allocFrame() orelse return error.OutOfFrames;
            };
            const pr = c.allocFrame() orelse return error.OutOfFrames;
            try s.held.put(c.gpa, va, .{ .pa = pa, .pristine = pr });
            break :blk .{ .pa = pa, .pristine = pr };
        };
        try cur.page(c.bytes(h.pa));
        @memcpy(c.bytes(h.pristine), c.bytes(h.pa));
        var p: u64 = pte_v | pte_u | pte_a;
        if (perm & proto.perm_r != 0) p |= pte_r;
        if (perm & proto.perm_w != 0) p |= pte_w | pte_r;
        if (perm & proto.perm_x != 0) p |= pte_x;
        const e = (try c.slot(s, va, true)).?;
        e.* = ((h.pa >> 12) << 10) | p;
        kw.kw_flush_tlb_range(c.cpu, va, va + page);
        c.stats.pages_in += 1;
    }

    /// A fault this core can answer itself: the first write to a clean
    /// writable page it holds.
    fn localFault(c: *Core, s: *Space) bool {
        const ev = c.cpu.ev;
        if (ev.access != kw.KW_ACCESS_WRITE) return false;
        const va = ev.addr & ~(page - 1);
        const e = (c.slot(s, va, false) catch return false) orelse return false;
        if (e.* & (pte_v | pte_w) != (pte_v | pte_w) or e.* & pte_d != 0) return false;
        if (!s.held.contains(va)) return false;
        e.* |= pte_d;
        s.dirty.append(c.gpa, va) catch return false;
        kw.kw_flush_tlb_range(c.cpu, va, va + page);
        c.stats.local_dirty_faults += 1;
        return true;
    }

    /// Handles one RUN frame (after its 4-byte header) and writes the EVENT
    /// into `out`.
    pub fn run(c: *Core, io: std.Io, body: []const u8, out: *proto.Builder, chan: u16, sink: Sink) !void {
        c.stats.runs += 1;
        var cur: proto.Cursor = .{ .buf = body };
        const pgd = try cur.int(u64);
        const quantum_ns = try cur.int(u64);
        const flags = try cur.int(u32);
        @memcpy(std.mem.asBytes(&c.regs), try cur.take(proto.regs_size));
        const n_inval = try cur.int(u32);
        const n_pages = try cur.int(u32);
        const s = try c.space(pgd);
        if (flags & proto.run_drop_all != 0) c.invalidate(s, 0, 1 << 48);
        for (0..n_inval) |_| {
            const start = try cur.int(u64);
            const end = try cur.int(u64);
            c.invalidate(s, start, end);
        }
        for (0..n_pages) |_| {
            const va = try cur.int(u64);
            const perm = try cur.int(u8);
            try c.install(s, va, perm, &cur);
        }

        const icount0 = c.cpu.icount;
        const t0 = std.Io.Clock.awake.now(io).toNanoseconds();
        // A short quantum (a process whose threads run on other CPUs too) is
        // checked every 2^18 instructions, a long one every 2^24.
        const chunk: u64 = if (quantum_ns != 0 and quantum_ns < 10 * std.time.ns_per_ms) 1 << 18 else 1 << 24;
        const kind: u32 = while (true) {
            c.cpu.budget = chunk;
            const k = kw.kw_run(c.cpu, &c.regs);
            switch (k) {
                kw.KW_EV_BUDGET => {
                    c.stats.budget_events += 1;
                    if (quantum_ns != 0 and std.Io.Clock.awake.now(io).toNanoseconds() - t0 >= quantum_ns) break k;
                },
                kw.KW_EV_INTERRUPT => {
                    @atomicStore(u32, &c.irq, 0, .monotonic);
                    break k;
                },
                kw.KW_EV_FAULT => {
                    if (!c.localFault(s)) break k;
                    kw.kw_clear_reservation(c.cpu);
                },
                else => break k,
            }
        };

        try out.reset(.event, chan);
        try out.int(u32, kind);
        try out.int(u32, c.cpu.ev.access);
        try out.int(u64, c.cpu.ev.addr);
        try out.int(u64, c.cpu.ev.insn);
        try out.int(u64, c.cpu.icount - icount0);
        try out.bytes(std.mem.asBytes(&c.regs));
        // Lazy: a tick leaves the written pages here; any other event brings them.
        if (kind == kw.KW_EV_BUDGET and flags & proto.run_lazy != 0) {
            try out.int(u32, 0);
            return;
        }
        try c.writeBack(s, out, chan, sink);
    }

    /// SYNC: the pages written since the last write-back, as DIRTY frames and
    /// a SYNCED (`u32 n, pages`) in `out`.
    pub fn sync(c: *Core, out: *proto.Builder, chan: u16, sink: Sink) !void {
        try out.reset(.synced, chan);
        const s = c.cur orelse {
            try out.int(u32, 0);
            return;
        };
        try c.writeBack(s, out, chan, sink);
    }

    /// Appends `u32 n, pages` of the dirty pages to `out`, sending full DIRTY
    /// frames on the way, and makes them clean here.
    fn writeBack(c: *Core, s: *Space, out: *proto.Builder, chan: u16, sink: Sink) !void {
        var chunk = try proto.Builder.init(c.gpa, .dirty, chan);
        defer chunk.deinit();
        var i: usize = 0;
        while (i < s.dirty.items.len) {
            // Everything left fits the final frame: write it there.
            const left = s.dirty.items.len - i;
            const final = left * (page + 16) <= proto.dirty_chunk;
            const b = if (final) out else &chunk;
            if (!final) try chunk.reset(.dirty, chan);
            const n_at = b.len();
            try b.int(u32, 0);
            var n: u32 = 0;
            while (i < s.dirty.items.len and (final or chunk.len() < proto.dirty_chunk)) : (i += 1) {
                const va = s.dirty.items[i];
                const h = s.held.get(va) orelse continue;
                try b.int(u64, va);
                try b.page(c.bytes(h.pa), c.bytes(h.pristine));
                @memcpy(c.bytes(h.pristine), c.bytes(h.pa));
                if (c.slot(s, va, false) catch null) |e| e.* &= ~pte_d;
                kw.kw_flush_tlb_range(c.cpu, va, va + page);
                n += 1;
            }
            b.patch32(n_at, n);
            if (final) {
                c.stats.pages_dirty += s.dirty.items.len;
                s.dirty.clearRetainingCapacity();
                return;
            }
            try sink.send(sink.ctx, chunk.list.items);
        }
        try out.int(u32, 0);
        c.stats.pages_dirty += s.dirty.items.len;
        s.dirty.clearRetainingCapacity();
    }
};
