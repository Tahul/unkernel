// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A remote core: runs guest user code with kwemu on shadow page tables,
//! either the native library (no JIT) or its wasm build with the JIT in a
//! Wasmtime store (wasmtime_exec.zig), whose memory then holds the frames,
//! struct kw_cpu and the registers. Home (the guest's kernel) owns every
//! page; this core holds copies:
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
//!
//! Threads: one at a time runs a core (its runner during a RUN, the
//! session's thread for SYNC between runs, runner.zig); any thread reads
//! its `stats` (`Stats.load`) and sets its interrupt word.

const std = @import("std");
const kw = @import("kw_h");
const proto = @import("proto.zig");
const wx = @import("kwnode_wasmtime");
const log = @import("log.zig").log;
pub const Executor = @import("config.zig").Executor;

const page: u64 = 4096;
const pa_base: u64 = 0x8000_0000;
const pte_v: u64 = 1 << 0;
const pte_r: u64 = 1 << 1;
const pte_w: u64 = 1 << 2;
const pte_x: u64 = 1 << 3;
const pte_u: u64 = 1 << 4;
const pte_a: u64 = 1 << 6;
const pte_d: u64 = 1 << 7;
/// The user addresses a core maps (4 levels of 9 bits over 4 KiB pages).
const va_limit: u64 = 1 << 48;

/// Whether this kwnode was built with Wasmtime (-Dwasmtime).
pub const wasmtime_available = wx.available;

/// Prepares the executor every core of this node gets (compiles the
/// Wasmtime executor's module once). `env` holds wasmtime_exec.zig's
/// KWNODE_JIT* switches; `ram`: the most frames one core may have.
pub fn setup(executor: Executor, ram: u64, env: anytype) !void {
    if (executor != .wasmtime) return;
    if (env.get("KWNODE_JIT_RECYCLE")) |n| wx.recycle_after = std.fmt.parseInt(u32, n, 10) catch wx.recycle_after;
    const off = struct {
        fn f(e: @TypeOf(env), k: []const u8) bool {
            return std.mem.eql(u8, e.get(k) orelse "", "0");
        }
    }.f;
    try wx.init(ram, .{
        .jit = !off(env, "KWNODE_JIT"),
        .eager = std.mem.eql(u8, env.get("KWNODE_JIT_EAGER") orelse "", "1"),
        .simd = !off(env, "KWNODE_JIT_SIMD"),
        .tail = !off(env, "KWNODE_JIT_TAIL"),
        .chain = std.mem.eql(u8, env.get("KWNODE_JIT_CHAIN") orelse "", "1"),
        .opt = !off(env, "KWNODE_WASMTIME_OPT"),
    });
}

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

/// A core's counters (node/PROTOCOL.md, STATS): written by the thread that
/// runs the core, read by STATS on another (`load`).
pub const Stats = struct {
    runs: u64 = 0,
    /// Nanoseconds inside the RUN loop (kw_run and local faults), and the
    /// instructions it retired.
    exec_ns: u64 = 0,
    insns: u64 = 0,
    /// Pages installed from RUNs.
    pages_in: u64 = 0,
    /// Written pages sent back (in EVENT, DIRTY and SYNCED), and their
    /// encoded size (address and encoding included).
    dirty_out: u64 = 0,
    dirty_bytes: u64 = 0,
    /// EVENTs by kind (KW_EV_*).
    events: [8]u64 = @splat(0),

    /// One writer: a plain add, stored whole for the reader.
    fn add(p: *u64, n: u64) void {
        @atomicStore(u64, p, p.* + n, .monotonic);
    }

    pub fn load(s: *const Stats) Stats {
        var r: Stats = .{};
        inline for (@typeInfo(Stats).@"struct".fields) |f| {
            if (f.type == u64) @field(r, f.name) = @atomicLoad(u64, &@field(s, f.name), .monotonic);
        }
        for (&r.events, &s.events) |*d, *x| d.* = @atomicLoad(u64, x, .monotonic);
        return r;
    }

    /// The EVENTs by the kinds STATS names.
    pub fn kinds(s: Stats) struct { syscall: u64, fault: u64, tick: u64, interrupt: u64, other: u64 } {
        const ev = s.events;
        return .{
            .syscall = ev[kw.KW_EV_SYSCALL],
            .fault = ev[kw.KW_EV_FAULT],
            .tick = ev[kw.KW_EV_BUDGET],
            .interrupt = ev[kw.KW_EV_INTERRUPT],
            .other = ev[kw.KW_EV_ILLEGAL] + ev[kw.KW_EV_BREAKPOINT] + ev[kw.KW_EV_MISALIGNED],
        };
    }

    pub fn merge(d: *Stats, x: Stats) void {
        inline for (@typeInfo(Stats).@"struct".fields) |f| {
            if (f.type == u64) @field(d, f.name) += @field(x, f.name);
        }
        for (&d.events, x.events) |*a, b| a.* += b;
    }
};

pub const Core = struct {
    gpa: std.mem.Allocator,
    mem: []align(4096) u8,
    next_frame: u64 = 0,
    free: std.ArrayList(u64) = .empty,
    cpu: *kw.struct_kw_cpu,
    /// The native executor's struct kw_cpu (empty with Wasmtime).
    cpu_block: []align(8) u8 = &.{},
    regs: *kw.struct_kw_regs,
    native_regs: kw.struct_kw_regs = std.mem.zeroes(kw.struct_kw_regs),
    /// The Wasmtime executor's store, if this core runs there.
    wasm: ?*wx.Cpu = null,
    /// Wasmtime trapped (a kwemu bug): this core runs nothing more.
    trapped: bool = false,
    spaces: std.AutoHashMapUnmanaged(u64, Space) = .empty,
    cur: ?*Space = null,
    cur_pgd: u64 = 0,
    stats: Stats = .{},
    /// kwemu polls this (cpu.irq_pending): INTERRUPT sets it, a RUN's dispatch clears it.
    irq: *u32,
    native_irq: u32 = 0,

    /// `ram`: bytes of frames (shadow tables, pages and their pristine copies).
    pub fn init(gpa: std.mem.Allocator, ram: u64, executor: Executor) !*Core {
        const c = try gpa.create(Core);
        errdefer gpa.destroy(c);
        if (executor == .wasmtime) {
            const w = try wx.Cpu.create(gpa, ram);
            c.* = .{ .gpa = gpa, .mem = w.mem, .cpu = w.cpu, .regs = w.regs, .irq = w.irq, .wasm = w };
            return c;
        }
        const mem = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(4096), @intCast(ram));
        errdefer std.heap.page_allocator.free(mem);
        const blk = try gpa.alignedAlloc(u8, .fromByteUnits(8), kw.KW_CPU_SIZE);
        c.* = .{ .gpa = gpa, .mem = mem, .cpu = @ptrCast(blk.ptr), .cpu_block = blk, .regs = &c.native_regs, .irq = &c.native_irq };
        kw.kw_cpu_init(c.cpu);
        c.cpu.phys_base = @intFromPtr(mem.ptr) -% pa_base;
        c.cpu.irq_pending = c.irq;
        return c;
    }

    pub fn deinit(c: *Core) void {
        const st = c.stats;
        const ev = st.kinds();
        log("core: {d} runs, {d} M insns in {d} ms; events: budget {d}, syscall {d}, fault {d}, interrupt {d}, other {d}", .{
            st.runs, st.insns / 1_000_000, st.exec_ns / std.time.ns_per_ms, ev.tick, ev.syscall, ev.fault, ev.interrupt, ev.other,
        });
        var it = c.spaces.valueIterator();
        while (it.next()) |s| {
            s.held.deinit(c.gpa);
            s.dirty.deinit(c.gpa);
        }
        c.spaces.deinit(c.gpa);
        c.free.deinit(c.gpa);
        if (c.wasm) |w| w.destroy() else {
            std.heap.page_allocator.free(c.mem);
            c.gpa.free(c.cpu_block);
        }
        c.gpa.destroy(c);
    }

    // kwemu's entry points, on whichever executor this core has.
    fn kwRun(c: *Core) u32 {
        if (c.wasm) |w| return w.run() catch {
            c.trapped = true;
            return kw.KW_EV_ILLEGAL;
        };
        return kw.kw_run(c.cpu, c.regs);
    }
    fn setPgd(c: *Core, pgd: u64) void {
        if (c.wasm) |w| w.setPgd(pgd) catch {
            c.trapped = true;
        } else kw.kw_set_pgd(c.cpu, pgd);
    }
    fn flushAll(c: *Core) void {
        if (c.wasm) |w| w.flushAll() catch {
            c.trapped = true;
        } else kw.kw_flush_tlb_all(c.cpu);
    }
    fn flushRange(c: *Core, start: u64, end: u64) void {
        if (c.wasm) |w| w.flushRange(start, end) catch {
            c.trapped = true;
        } else kw.kw_flush_tlb_range(c.cpu, start, end);
    }
    fn clearReservation(c: *Core) void {
        if (c.wasm) |w| w.clearReservation() catch {
            c.trapped = true;
        } else kw.kw_clear_reservation(c.cpu);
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

    /// A frame, after `evict` if none is free.
    fn frame(c: *Core) !u64 {
        if (c.allocFrame()) |pa| return pa;
        c.evict();
        return c.allocFrame() orelse error.OutOfFrames;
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
                e.* = ((try c.frame() >> 12) << 10) | pte_v;
            }
            t = (e.* >> 10) << 12;
        }
        return &c.table(t)[@intCast((va >> 12) & 511)];
    }

    fn space(c: *Core, pgd: u64) !*Space {
        if (c.cur) |s| if (c.cur_pgd == pgd) return s;
        const s = c.spaces.getPtr(pgd) orelse blk: {
            const root = try c.frame();
            errdefer c.free.append(c.gpa, root) catch {};
            const gop = try c.spaces.getOrPut(c.gpa, pgd);
            gop.value_ptr.* = .{ .root = root };
            break :blk gop.value_ptr;
        };
        c.cur = s;
        c.cur_pgd = pgd;
        c.setPgd(s.root);
        return s;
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
        c.flushRange(start, end);
    }

    /// Out of frames: forget every clean page of every space, and every
    /// space but the current one that has no written pages left, with its
    /// tables (a process that exited leaves its space behind). Home still
    /// has it all; pages fault and come again.
    fn evict(c: *Core) void {
        var dead: std.ArrayList(u64) = .empty;
        defer dead.deinit(c.gpa);
        var it = c.spaces.iterator();
        while (it.next()) |kv| {
            const s = kv.value_ptr;
            var doomed: std.ArrayList(u64) = .empty;
            defer doomed.deinit(c.gpa);
            var hit = s.held.keyIterator();
            outer: while (hit.next()) |k| {
                for (s.dirty.items) |d| if (d == k.*) continue :outer;
                doomed.append(c.gpa, k.*) catch {};
            }
            for (doomed.items) |va| c.drop(s, va);
            if (s == c.cur or s.held.count() != 0) continue;
            c.freeTable(s.root, 3);
            s.held.deinit(c.gpa);
            s.dirty.deinit(c.gpa);
            dead.append(c.gpa, kv.key_ptr.*) catch {};
        }
        // Removing leaves the other entries (and c.cur) where they are.
        for (dead.items) |pgd| _ = c.spaces.remove(pgd);
        c.flushAll();
    }

    /// Frees a page table and the tables below it (not the pages).
    fn freeTable(c: *Core, t: u64, level: u2) void {
        if (level > 0) for (c.table(t)) |e| if (e & pte_v != 0) c.freeTable((e >> 10) << 12, level - 1);
        c.free.append(c.gpa, t) catch {};
    }

    fn install(c: *Core, s: *Space, va: u64, perm: u8, cur: *proto.Cursor) !void {
        // The tables map 48 bits of page addresses: another va would alias
        // one of them (two copies held for one PTE).
        if (va >= va_limit or va % page != 0) return error.BadAddress;
        // The slot first: an eviction for its tables would drop a page
        // installed before it (clean), and s's tables stay.
        const e = (try c.slot(s, va, true)).?;
        const h: Held = if (s.held.get(va)) |h| h else blk: {
            const pa = try c.frame();
            const pr = c.frame() catch |err| {
                c.free.append(c.gpa, pa) catch {};
                return err;
            };
            try s.held.put(c.gpa, va, .{ .pa = pa, .pristine = pr });
            break :blk .{ .pa = pa, .pristine = pr };
        };
        try cur.page(c.bytes(h.pa));
        @memcpy(c.bytes(h.pristine), c.bytes(h.pa));
        var p: u64 = pte_v | pte_u | pte_a;
        if (perm & proto.perm_r != 0) p |= pte_r;
        if (perm & proto.perm_w != 0) p |= pte_w | pte_r;
        if (perm & proto.perm_x != 0) p |= pte_x;
        e.* = ((h.pa >> 12) << 10) | p;
        c.flushRange(va, va + page);
        Stats.add(&c.stats.pages_in, 1);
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
        c.flushRange(va, va + page);
        return true;
    }

    /// Handles one RUN frame (after its 4-byte header) and writes the EVENT
    /// into `out`.
    pub fn run(c: *Core, io: std.Io, body: []const u8, out: *proto.Builder, chan: u16, sink: Sink) !void {
        if (c.trapped) return error.ExecutorTrap;
        Stats.add(&c.stats.runs, 1);
        var cur: proto.Cursor = .{ .buf = body };
        const pgd = try cur.int(u64);
        const quantum_ns = try cur.int(u64);
        const flags = try cur.int(u32);
        @memcpy(std.mem.asBytes(c.regs), try cur.take(proto.regs_size));
        const n_inval = try cur.int(u32);
        const n_pages = try cur.int(u32);
        const s = try c.space(pgd);
        if (flags & proto.run_drop_all != 0) c.invalidate(s, 0, va_limit);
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
            if (c.wasm) |w| if (w.full()) w.recycle() catch {
                c.trapped = true;
                return error.ExecutorTrap;
            };
            c.cpu.budget = chunk;
            const k = c.kwRun();
            if (c.trapped) return error.ExecutorTrap;
            switch (k) {
                kw.KW_EV_BUDGET => {
                    if (quantum_ns != 0 and std.Io.Clock.awake.now(io).toNanoseconds() - t0 >= quantum_ns) break k;
                },
                kw.KW_EV_INTERRUPT => {
                    @atomicStore(u32, c.irq, 0, .monotonic);
                    break k;
                },
                kw.KW_EV_FAULT => {
                    if (!c.localFault(s)) break k;
                    c.clearReservation();
                },
                else => break k,
            }
        };

        Stats.add(&c.stats.exec_ns, @intCast(std.Io.Clock.awake.now(io).toNanoseconds() - t0));
        Stats.add(&c.stats.insns, c.cpu.icount - icount0);
        Stats.add(&c.stats.events[kind & 7], 1);
        try out.reset(.event, chan);
        try out.int(u32, kind);
        try out.int(u32, c.cpu.ev.access);
        try out.int(u64, c.cpu.ev.addr);
        try out.int(u64, c.cpu.ev.insn);
        try out.int(u64, c.cpu.icount - icount0);
        try out.bytes(std.mem.asBytes(c.regs));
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
        // DIRTY frames only when the pages do not fit the final frame (rare).
        var chunk: proto.Builder = .{ .gpa = c.gpa };
        defer chunk.deinit();
        var i: usize = 0;
        var n_sent: u64 = 0;
        var encoded: u64 = 0;
        while (i < s.dirty.items.len) {
            // Everything left fits the final frame: write it there.
            const left = s.dirty.items.len - i;
            const final = left * (page + 16) <= proto.dirty_chunk;
            const b = if (final) out else &chunk;
            if (!final) try chunk.reset(.dirty, chan);
            const n_at = b.len();
            try b.int(u32, 0);
            const pages_at = b.len();
            var n: u32 = 0;
            while (i < s.dirty.items.len and (final or chunk.len() < proto.dirty_chunk)) : (i += 1) {
                const va = s.dirty.items[i];
                const h = s.held.get(va) orelse continue;
                try b.int(u64, va);
                try b.page(c.bytes(h.pa), c.bytes(h.pristine));
                @memcpy(c.bytes(h.pristine), c.bytes(h.pa));
                if (c.slot(s, va, false) catch null) |e| e.* &= ~pte_d;
                c.flushRange(va, va + page);
                n += 1;
            }
            b.patch32(n_at, n);
            n_sent += n;
            encoded += b.len() - pages_at;
            if (final) break;
            try sink.send(sink.ctx, chunk.list.items);
        } else try out.int(u32, 0);
        Stats.add(&c.stats.dirty_out, n_sent);
        Stats.add(&c.stats.dirty_bytes, encoded);
        s.dirty.clearRetainingCapacity();
    }
};

/// A RUN body (after the header) of `str x0, [x1]; svc #0` at 0x400000 in
/// address space `pgd`, x1 pointing at a writable zero page at `data`.
fn testRun(b: *proto.Builder, pgd: u64, data: u64) !void {
    var code: [page]u8 = @splat(0);
    std.mem.writeInt(u32, code[0..4], 0xf9000020, .little); // str x0, [x1]
    std.mem.writeInt(u32, code[4..8], 0xd4000001, .little); // svc #0
    var regs = std.mem.zeroes(kw.struct_kw_regs);
    regs.x[1] = data;
    regs.pc = 0x400000;
    b.list.shrinkRetainingCapacity(4);
    try b.int(u64, pgd);
    try b.int(u64, std.time.ns_per_ms);
    try b.int(u32, 0);
    try b.bytes(std.mem.asBytes(&regs));
    try b.int(u32, 0);
    try b.int(u32, 2);
    try b.int(u64, 0x400000);
    try b.int(u8, proto.perm_r | proto.perm_x);
    try b.page(&code, null);
    try b.int(u64, data);
    try b.int(u8, proto.perm_r | proto.perm_w);
    try b.int(u8, @intFromEnum(proto.Enc.zero));
}

const no_dirty_frames: Sink = .{ .ctx = undefined, .send = struct {
    fn f(_: *anyopaque, _: []const u8) anyerror!void {
        return error.Unexpected;
    }
}.f };

test "pages outside the 48-bit address space or unaligned are refused" {
    const gpa = std.testing.allocator;
    const c = try Core.init(gpa, 64 * page, .native);
    defer c.deinit();
    var body = try proto.Builder.init(gpa, .run, 0);
    defer body.deinit();
    var out = try proto.Builder.init(gpa, .event, 0);
    defer out.deinit();
    try testRun(&body, 0x1000, 0x500000);
    try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
    // 0x500000 + 2^48 would share 0x500000's PTE.
    try testRun(&body, 0x1000, 0x500000 + va_limit);
    try std.testing.expectError(error.BadAddress, c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames));
    try testRun(&body, 0x1000, 0x500008);
    try std.testing.expectError(error.BadAddress, c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames));
}

test "mutated RUN bodies: an error or an EVENT, never a crash" {
    const gpa = std.testing.allocator;
    const c = try Core.init(gpa, 64 * page, .native);
    defer c.deinit();
    var body = try proto.Builder.init(gpa, .run, 0);
    defer body.deinit();
    var out = try proto.Builder.init(gpa, .event, 0);
    defer out.deinit();
    try testRun(&body, 0x1000, 0x500000);
    const good = try gpa.dupe(u8, body.list.items[4..]);
    defer gpa.free(good);
    var rng = std.Random.DefaultPrng.init(11);
    const r = rng.random();
    const buf = try gpa.alloc(u8, good.len + 64);
    defer gpa.free(buf);
    for (0..3000) |_| {
        @memcpy(buf[0..good.len], good);
        r.bytes(buf[good.len..]);
        for (0..r.uintLessThan(usize, 6)) |_| buf[r.uintLessThan(usize, good.len)] = r.int(u8);
        // A quantum, so that mutated code that loops ends.
        std.mem.writeInt(u64, buf[8..16], std.time.ns_per_ms, .little);
        const n = r.uintLessThan(usize, buf.len + 1);
        c.run(std.testing.io, buf[0..n], &out, 0, no_dirty_frames) catch continue;
    }
}

test "spaces left behind are evicted with their tables" {
    const gpa = std.testing.allocator;
    // 32 frames: a space with one page takes six (four tables, the page, its copy).
    const c = try Core.init(gpa, 32 * page, .native);
    defer c.deinit();
    var body = try proto.Builder.init(gpa, .run, 0);
    defer body.deinit();
    var out = try proto.Builder.init(gpa, .event, 0);
    defer out.deinit();
    // A process per pgd, each writing a page: far more than the frames hold.
    for (1..100) |i| {
        try testRun(&body, i << 12, 0x500000);
        try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
        var cur: proto.Cursor = .{ .buf = out.list.items[4..] };
        try std.testing.expectEqual(@as(u32, kw.KW_EV_SYSCALL), try cur.int(u32));
        _ = try cur.take(4 + 8 + 8 + 8 + proto.regs_size);
        try std.testing.expectEqual(1, try cur.int(u32)); // the page written, back
    }
    try std.testing.expect(c.spaces.count() < 10);
    const st = c.stats.load();
    try std.testing.expectEqual(99, st.runs);
    try std.testing.expectEqual(99, st.dirty_out);
    try std.testing.expectEqual(198, st.pages_in);
}
