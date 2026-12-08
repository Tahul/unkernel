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
const hvf = @import("exec_hvf.zig");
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

/// Whether this kwnode can run cores on Hypervisor.framework (macOS on Apple Silicon).
pub const hvf_available = hvf.available;

/// Prepares the executor every core of this node gets (compiles the
/// Wasmtime executor's module once, creates the Hypervisor.framework VM).
/// `env` holds wasmtime_exec.zig's KWNODE_JIT* switches; `ram`: the most
/// frames one core may have.
pub fn setup(io: std.Io, executor: Executor, ram: u64, env: anytype) !void {
    if (executor == .hvf) return hvf.setup(io);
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
    io: std.Io,
    mem: []align(4096) u8,
    /// The physical address of mem[0]: pa_base, or with Hypervisor.framework
    /// the IPA the frames are mapped at (the tables hold those).
    pbase: u64 = pa_base,
    /// Hypervisor.framework: its vCPU (created on the runner's thread at the
    /// first RUN), the tables in the architecture's format, the TLB flush the
    /// next entry owes (`flush_va` for one page).
    hv: ?*hvf.Cpu = null,
    hv_cpu: hvf.Cpu = .{},
    flush: hvf.Enter = .plain,
    flush_va: u64 = 0,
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
    pub fn init(gpa: std.mem.Allocator, io: std.Io, ram: u64, executor: Executor) !*Core {
        const c = try gpa.create(Core);
        errdefer gpa.destroy(c);
        if (executor == .wasmtime) {
            const w = try wx.Cpu.create(gpa, ram);
            c.* = .{ .gpa = gpa, .io = io, .mem = w.mem, .cpu = w.cpu, .regs = w.regs, .irq = w.irq, .wasm = w };
            return c;
        }
        if (executor == .hvf) {
            // Whole 16 KiB host pages (the VM maps no less); only the public
            // head of a struct kw_cpu (the events and counters exec.zig reads).
            const len = std.mem.alignForward(usize, @intCast(ram), 16 << 10);
            const mem = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(16 << 10), len);
            errdefer std.heap.page_allocator.free(mem);
            const blk = try gpa.alignedAlloc(u8, .fromByteUnits(8), @sizeOf(kw.struct_kw_cpu));
            errdefer gpa.free(blk);
            @memset(blk, 0);
            const ipa = try hvf.mapFrames(io, mem);
            c.* = .{ .gpa = gpa, .io = io, .mem = mem, .pbase = ipa, .cpu = @ptrCast(blk.ptr), .cpu_block = blk, .regs = &c.native_regs, .irq = &c.native_irq };
            c.hv = &c.hv_cpu;
            return c;
        }
        const mem = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(4096), @intCast(ram));
        errdefer std.heap.page_allocator.free(mem);
        const blk = try gpa.alignedAlloc(u8, .fromByteUnits(8), kw.KW_CPU_SIZE);
        c.* = .{ .gpa = gpa, .io = io, .mem = mem, .cpu = @ptrCast(blk.ptr), .cpu_block = blk, .regs = &c.native_regs, .irq = &c.native_irq };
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
            if (c.hv != null) hvf.unmapFrames(c.io, c.pbase, c.mem.len);
            std.heap.page_allocator.free(c.mem);
            c.gpa.free(c.cpu_block);
        }
        c.gpa.destroy(c);
    }

    /// On the runner's thread as it ends: what belongs to that thread (the vCPU).
    pub fn threadExit(c: *Core) void {
        if (c.hv) |h| h.destroy();
    }

    /// Any thread, after setting `irq`: a RUN that does not poll it ends.
    pub fn kick(c: *Core) void {
        if (c.hv) |h| h.kick();
    }

    // The tables' entries: kwemu's (kw_emu.h, Sv48) or, with
    // Hypervisor.framework, the architecture's (exec_hvf.zig, desc).
    fn tableEntry(c: *const Core, pa: u64) u64 {
        return if (c.hv != null) pa | hvf.desc.table else ((pa >> 12) << 10) | pte_v;
    }
    fn entryAddr(c: *const Core, e: u64) u64 {
        return if (c.hv != null) e & hvf.desc.addr_mask else (e >> 10) << 12;
    }
    fn leafEntry(c: *const Core, pa: u64, perm: u8) u64 {
        if (c.hv != null) {
            const d = hvf.desc;
            var e: u64 = pa | d.page | d.normal | d.pxn;
            // Writable pages start read-only: the first write faults (localFault).
            if (perm & proto.perm_w != 0) e |= d.sw_write | d.ap_ro else if (perm & proto.perm_r != 0) e |= d.ap_ro else e |= d.ap_el1;
            if (perm & proto.perm_x == 0) e |= d.uxn;
            return e;
        }
        var p: u64 = pte_v | pte_u | pte_a;
        if (perm & proto.perm_r != 0) p |= pte_r;
        if (perm & proto.perm_w != 0) p |= pte_w | pte_r;
        if (perm & proto.perm_x != 0) p |= pte_x;
        return ((pa >> 12) << 10) | p;
    }
    /// A writable page not written since its last write-back.
    fn cleanWritable(c: *const Core, e: u64) bool {
        if (c.hv != null) return e & hvf.desc.valid != 0 and e & hvf.desc.sw_write != 0 and e & hvf.desc.sw_dirty == 0;
        return e & (pte_v | pte_w) == (pte_v | pte_w) and e & pte_d == 0;
    }
    fn markDirty(c: *const Core, e: u64) u64 {
        if (c.hv != null) return (e & ~hvf.desc.ap_mask) | hvf.desc.ap_rw | hvf.desc.sw_dirty;
        return e | pte_d;
    }
    fn markClean(c: *const Core, e: u64) u64 {
        if (c.hv != null) return if (e & hvf.desc.sw_write != 0) (e & ~(hvf.desc.ap_mask | hvf.desc.sw_dirty)) | hvf.desc.ap_ro else e;
        return e & ~pte_d;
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
        // One ASID for every space: a switch flushes the whole TLB.
        if (c.hv != null) {
            c.flush = .flush_all;
            return;
        }
        if (c.wasm) |w| w.setPgd(pgd) catch {
            c.trapped = true;
        } else kw.kw_set_pgd(c.cpu, pgd);
    }
    fn flushAll(c: *Core) void {
        if (c.hv != null) {
            c.flush = .flush_all;
            return;
        }
        if (c.wasm) |w| w.flushAll() catch {
            c.trapped = true;
        } else kw.kw_flush_tlb_all(c.cpu);
    }
    fn flushRange(c: *Core, start: u64, end: u64) void {
        if (c.hv != null) {
            // One page: TLBI VALE1 on the way in; more: the whole TLB.
            if (c.flush == .plain and end -| start <= page) {
                c.flush = .flush_page;
                c.flush_va = start;
            } else if (!(c.flush == .flush_page and c.flush_va == start and end -| start <= page)) c.flush = .flush_all;
            return;
        }
        if (c.wasm) |w| w.flushRange(start, end) catch {
            c.trapped = true;
        } else kw.kw_flush_tlb_range(c.cpu, start, end);
    }
    fn clearReservation(c: *Core) void {
        // Hypervisor.framework: every entry runs CLREX.
        if (c.hv != null) return;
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
        const pa = c.pbase + c.next_frame;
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
        return @ptrCast(c.mem.ptr + @as(usize, @intCast(pa - c.pbase)));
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
                e.* = c.tableEntry(try c.frame());
            }
            t = c.entryAddr(e.*);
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
        if (level > 0) for (c.table(t)) |e| if (e & pte_v != 0) c.freeTable(c.entryAddr(e), level - 1);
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
        if (c.hv != null and perm & proto.perm_x != 0) hvf.icacheInvalidate(c.bytes(h.pa));
        e.* = c.leafEntry(h.pa, perm);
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
        if (!c.cleanWritable(e.*)) return false;
        if (!s.held.contains(va)) return false;
        e.* = c.markDirty(e.*);
        s.dirty.append(c.gpa, va) catch return false;
        c.flushRange(va, va + page);
        return true;
    }

    // ---- Hypervisor.framework (exec_hvf.zig) ----

    fn hvFrame(ctx: *anyopaque) anyerror!u64 {
        return @as(*Core, @ptrCast(@alignCast(ctx))).frame();
    }
    fn hvBytes(ctx: *anyopaque, pa: u64) *[4096]u8 {
        return @as(*Core, @ptrCast(@alignCast(ctx))).bytes(pa);
    }

    /// The vCPU, created on this (the runner's) thread at its first RUN.
    fn vcpu(c: *Core) !*hvf.Cpu {
        const h = c.hv.?;
        if (!h.live.load(.acquire)) {
            try h.create(.{ .ctx = c, .alloc = hvFrame, .bytes = hvBytes });
            c.flush = .flush_all;
        }
        return h;
    }

    /// The instruction word at `va` in space `s` (0 if not held).
    fn insnAt(c: *Core, s: *Space, va: u64) u64 {
        const e = (c.slot(s, va & ~(page - 1), false) catch return 0) orelse return 0;
        if (e.* & pte_v == 0) return 0;
        return std.mem.readInt(u32, c.bytes(c.entryAddr(e.*))[@intCast(va & (page - 1))..][0..4], .little);
    }

    /// An EL0 MRS that traps (ESR EC 0x18): the value kwemu gives
    /// (src/a64/branch.zig, sysreg), or null (ILLEGAL there too). `ran_ns`:
    /// this RUN's time so far, for CNTVCT_EL0 (kwemu's retired count; here
    /// nanoseconds, so that CNTFRQ_EL0 is kwemu's 1 GHz as well).
    fn sysregValue(c: *Core, iss: u64, ran_ns: u64) ?u64 {
        if (iss & 1 == 0) return null; // MSR: none of the trapped ones is writable at EL0
        const op0 = (iss >> 20) & 3;
        const op2 = (iss >> 17) & 7;
        const op1 = (iss >> 14) & 7;
        const crn = (iss >> 10) & 15;
        const crm = (iss >> 1) & 15;
        if (op0 != 3) return null;
        if (op1 == 3 and crn == 14 and crm == 0) return switch (op2) {
            0 => 1_000_000_000, // CNTFRQ_EL0
            2 => c.cpu.icount + ran_ns, // CNTVCT_EL0
            else => null,
        };
        if (op1 != 0 or crn != 0) return null;
        if (crm == 0) return switch (op2) {
            0 => 0x000f_0000, // MIDR_EL1 (branch.zig midr)
            5 => 0x8000_0000, // MPIDR_EL1
            6 => 0, // REVIDR_EL1
            else => null,
        };
        if (crm < 2) return null;
        return switch ((crm << 3) | op2) {
            (4 << 3) | 0 => 0x11, // ID_AA64PFR0_EL1
            (5 << 3) | 0 => 0x6, // ID_AA64DFR0_EL1
            (6 << 3) | 0 => isar0(),
            (6 << 3) | 1 => if (kw.kw_isa_supported() & kw.KW_ISA_JSCVT != 0) 1 << 12 else 0, // ID_AA64ISAR1_EL1.JSCVT
            (7 << 3) | 0 => 0x0000_0111_ff00_0000, // ID_AA64MMFR0_EL1
            else => 0,
        };
    }

    /// ID_AA64ISAR0_EL1 for kwemu's features (branch.zig idAa64isar0, all
    /// implemented ones enabled, as kw_cpu_init leaves them): what the
    /// guest's kernel reports in AT_HWCAP.
    fn isar0() u64 {
        const isa = kw.kw_isa_supported();
        var v: u64 = 0;
        if (isa & kw.KW_ISA_AES != 0) v |= @as(u64, if (isa & kw.KW_ISA_PMULL != 0) 2 else 1) << 4;
        if (isa & kw.KW_ISA_SHA1 != 0) v |= 1 << 8;
        if (isa & kw.KW_ISA_SHA2 != 0) v |= @as(u64, if (isa & kw.KW_ISA_SHA512 != 0) 2 else 1) << 12;
        if (isa & kw.KW_ISA_CRC32 != 0) v |= 1 << 16;
        if (isa & kw.KW_ISA_LSE != 0) v |= 2 << 20;
        if (isa & kw.KW_ISA_SHA3 != 0) v |= 1 << 32;
        if (isa & kw.KW_ISA_DOTPROD != 0) v |= 1 << 44;
        return v;
    }

    /// One RUN on the vCPU: what kwemu's loop does, from the vCPU's exits.
    /// Returns the event kind with c.cpu.ev and c.regs filled.
    fn hvfRun(c: *Core, s: *Space, quantum_ns: u64, t0: i96) !u32 {
        const h = c.vcpu() catch |e| {
            log("hvf: vCPU: {s}", .{@errorName(e)});
            c.trapped = true;
            return error.ExecutorTrap;
        };
        try h.load(c.regs);
        var pc = c.regs.pc;
        var pstate: u64 = c.regs.nzcv & 0xf000_0000; // EL0t
        // Inside the EL1 stub (an exit while it ran): resume it as it is.
        var resume_stub = false;
        c.cpu.ev = std.mem.zeroes(kw.struct_kw_event);
        const kind: u32 = while (true) {
            const now = std.Io.Clock.awake.now(c.io).toNanoseconds();
            const ran: u64 = @intCast(now - t0);
            if (@atomicLoad(u32, c.irq, .monotonic) != 0) {
                @atomicStore(u32, c.irq, 0, .monotonic);
                if (!resume_stub) break kw.KW_EV_INTERRUPT;
            }
            // No timer while the stub finishes (it fires at once if due).
            if (quantum_ns != 0 and !resume_stub) {
                if (ran >= quantum_ns) break kw.KW_EV_BUDGET;
                try h.arm(quantum_ns - ran);
            } else try h.arm(0);
            const x = if (resume_stub) try h.resumeRun() else blk: {
                const enter = c.flush;
                c.flush = .plain;
                break :blk try h.run(s.root, pc, pstate, enter, c.flush_va);
            };
            resume_stub = false;
            switch (x.reason) {
                .canceled, .vtimer => {
                    // Wherever the vCPU was: at EL0 its pc and PSTATE, else in the stub.
                    const cpsr = try h.getX(hvf.reg_cpsr);
                    if (cpsr & 0xf != 0) {
                        resume_stub = true;
                    } else {
                        pc = try h.getX(hvf.reg_pc);
                        pstate = cpsr;
                    }
                    continue;
                },
                .exception => {},
                else => {
                    log("hvf: exit reason {d}", .{@intFromEnum(x.reason)});
                    c.trapped = true;
                    return error.ExecutorTrap;
                },
            }
            if (x.vector != @intFromEnum(hvf.Vector.sync)) {
                log("hvf: unexpected exit: vector {x}, esr {x}, far {x}, elr {x}", .{ x.vector, x.esr, x.far, x.elr });
                c.trapped = true;
                return error.ExecutorTrap;
            }
            pc = x.elr;
            pstate = x.spsr;
            const iss = x.esr & 0x1ff_ffff;
            // Tagged addresses (TBI0): the page is the low 56 bits'.
            const far = x.far & 0x00ff_ffff_ffff_ffff;
            switch (hvf.esrClass(x.esr)) {
                hvf.ec.svc64 => break kw.KW_EV_SYSCALL,
                hvf.ec.dabt_lower => {
                    const dfsc = iss & 0x3f;
                    if (dfsc == 0x21) {
                        c.cpu.ev.addr = far;
                        break kw.KW_EV_MISALIGNED;
                    }
                    if (dfsc < 0x04 or dfsc > 0x0f) {
                        log("hvf: data abort {x} at {x}, pc {x}", .{ dfsc, far, pc });
                        c.cpu.ev.addr = pc;
                        c.cpu.ev.insn = c.insnAt(s, pc);
                        break kw.KW_EV_ILLEGAL;
                    }
                    // WnR, but cache maintenance (CM) reads.
                    const write = iss & (1 << 6) != 0 and iss & (1 << 8) == 0;
                    c.cpu.ev.access = if (write) kw.KW_ACCESS_WRITE else kw.KW_ACCESS_READ;
                    c.cpu.ev.addr = far;
                    if (write and dfsc >= 0x0c and c.localFault(s)) {
                        c.cpu.ev = std.mem.zeroes(kw.struct_kw_event);
                        continue;
                    }
                    break kw.KW_EV_FAULT;
                },
                hvf.ec.iabt_lower => {
                    c.cpu.ev.access = kw.KW_ACCESS_EXEC;
                    c.cpu.ev.addr = far;
                    break kw.KW_EV_FAULT;
                },
                hvf.ec.pc_align => {
                    c.cpu.ev.addr = far;
                    break kw.KW_EV_MISALIGNED;
                },
                hvf.ec.brk64 => {
                    c.cpu.ev.addr = pc;
                    c.cpu.ev.insn = c.insnAt(s, pc);
                    break kw.KW_EV_BREAKPOINT;
                },
                hvf.ec.wfx => pc += 4, // NOPs, as in kwemu
                hvf.ec.sysreg => {
                    if (c.sysregValue(iss, ran)) |v| {
                        const rt: u32 = @intCast((iss >> 5) & 31);
                        if (rt != 31) try h.setX(rt, v);
                        pc += 4;
                        continue;
                    }
                    c.cpu.ev.addr = pc;
                    c.cpu.ev.insn = c.insnAt(s, pc);
                    break kw.KW_EV_ILLEGAL;
                },
                else => {
                    c.cpu.ev.addr = pc;
                    c.cpu.ev.insn = c.insnAt(s, pc);
                    break kw.KW_EV_ILLEGAL;
                },
            }
        };
        try h.save(c.regs);
        c.regs.pc = pc;
        c.regs.nzcv = @truncate(pstate & 0xf000_0000);
        c.cpu.ev.kind = kind;
        return kind;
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
        const kind: u32 = if (c.hv != null) try c.hvfRun(s, quantum_ns, t0) else while (true) {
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

        const ran_ns: u64 = @intCast(std.Io.Clock.awake.now(io).toNanoseconds() - t0);
        // Hypervisor.framework retires instructions uncounted: its count is
        // nanoseconds, kwemu's nominal 1 GHz (CNTFRQ_EL0 there and here).
        if (c.hv != null) c.cpu.icount += ran_ns;
        Stats.add(&c.stats.exec_ns, ran_ns);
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
                if (c.slot(s, va, false) catch null) |e| e.* = c.markClean(e.*);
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
    const c = try Core.init(gpa, std.testing.io, 64 * page, .native);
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
    const c = try Core.init(gpa, std.testing.io, 64 * page, .native);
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
    const c = try Core.init(gpa, std.testing.io, 32 * page, .native);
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

// ---- Hypervisor.framework against kwemu (macOS on Apple Silicon) ----

/// A RUN body (after the header): `code` at 0x400000 (r-x), a zero page at
/// 0x500000 (rw-) and a data page at 0x600000 (r--, bytes 0..7 = 0x1122..),
/// registers from `regs`.
fn codeRun(b: *proto.Builder, pgd: u64, quantum_ns: u64, regs: kw.struct_kw_regs, code: []const u32) !void {
    var text: [page]u8 = @splat(0);
    for (code, 0..) |w, i| std.mem.writeInt(u32, text[i * 4 ..][0..4], w, .little);
    var ro: [page]u8 = @splat(0);
    std.mem.writeInt(u64, ro[0..8], 0x1122_3344_5566_7788, .little);
    var r = regs;
    r.pc = 0x400000;
    b.list.shrinkRetainingCapacity(4);
    try b.int(u64, pgd);
    try b.int(u64, quantum_ns);
    try b.int(u32, 0);
    try b.bytes(std.mem.asBytes(&r));
    try b.int(u32, 0);
    try b.int(u32, 3);
    try b.int(u64, 0x400000);
    try b.int(u8, proto.perm_r | proto.perm_x);
    try b.page(&text, null);
    try b.int(u64, 0x500000);
    try b.int(u8, proto.perm_r | proto.perm_w);
    try b.int(u8, @intFromEnum(proto.Enc.zero));
    try b.int(u64, 0x600000);
    try b.int(u8, proto.perm_r);
    try b.page(&ro, null);
}

/// The EVENT a RUN of `code` gives on each executor, but the retired count
/// (hvf counts nanoseconds), equal.
fn sameEvent(regs: kw.struct_kw_regs, code: []const u32) !void {
    const gpa = std.testing.allocator;
    try hvf.setup(std.testing.io);
    var outs: [2]std.ArrayList(u8) = .{ .empty, .empty };
    defer for (&outs) |*o| o.deinit(gpa);
    for ([_]Executor{ .native, .hvf }, 0..) |ex, i| {
        const c = try Core.init(gpa, std.testing.io, 64 * page, ex);
        defer c.deinit();
        defer c.threadExit();
        var body = try proto.Builder.init(gpa, .run, 0);
        defer body.deinit();
        var out = try proto.Builder.init(gpa, .event, 0);
        defer out.deinit();
        try codeRun(&body, 0x1000, 0, regs, code);
        try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
        try outs[i].appendSlice(gpa, out.list.items);
        // The retired count: kind, access, addr, insn, then u64 at 28.
        @memset(outs[i].items[4 + 24 .. 4 + 32], 0);
    }
    std.testing.expectEqualSlices(u8, outs[0].items, outs[1].items) catch |e| {
        const k = [2]u32{ std.mem.readInt(u32, outs[0].items[4..8], .little), std.mem.readInt(u32, outs[1].items[4..8], .little) };
        std.debug.print("kwemu kind {d} addr {x}, hvf kind {d} addr {x}\n", .{ k[0], std.mem.readInt(u64, outs[0].items[12..20], .little), k[1], std.mem.readInt(u64, outs[1].items[12..20], .little) });
        return e;
    };
}

test "hvf: the same EVENTs as kwemu" {
    if (!hvf.available) return error.SkipZigTest;
    var r = std.mem.zeroes(kw.struct_kw_regs);
    r.x[1] = 0x500000;
    r.x[2] = 0x600000;
    r.x[0] = 0xdead_beef;
    r.nzcv = 0x6000_0000;
    r.fpcr = 0x0300_0000;
    r.tpidr_el0 = 0x7777;
    for (&r.v, 0..) |*v, i| v.* = .{ i * 0x0101_0101, ~@as(u64, i) };
    // str x0, [x1]; ldr x3, [x2]; svc #0: a written page back, a read, a syscall.
    try sameEvent(r, &.{ 0xf9000020, 0xf9400043, 0xd4000001 });
    // add x0, x0, #1; fadd d0, d0, d1; mrs x4, tpidr_el0; adds x5, x0, x0; svc
    try sameEvent(r, &.{ 0x91000400, 0x1e612800, 0xd53bd044, 0xab000005, 0xd4000001 });
    // A read fault outside the pages: ldr x3, [x0] (0xdeadbeef).
    try sameEvent(r, &.{0xf9400003});
    // A write to the read-only page: str x0, [x2].
    try sameEvent(r, &.{0xf9000040});
    // A jump to an address with no page: br x0.
    try sameEvent(r, &.{0xd61f0000});
    // brk #7; udf #0.
    try sameEvent(r, &.{0xd42000e0});
    try sameEvent(r, &.{0x00000000});
    // mrs x6, id_aa64isar0_el1; mrs x7, midr_el1; mrs x8, cntfrq_el0; wfi; svc
    try sameEvent(r, &.{ 0xd5380606, 0xd5380007, 0xd53be008, 0xd503207f, 0xd4000001 });
    // ldxr x9, [x1]; stxr w10, x0, [x1]; svc: an exclusive pair on a page written first.
    try sameEvent(r, &.{ 0xc85f7c29, 0xc80a7c20, 0xd4000001 });
    // dc zva, x1 (a 64-byte block of the zero page); svc.
    try sameEvent(r, &.{ 0xd50b7421, 0xd4000001 });
}

test "hvf: a quantum ends a loop, INTERRUPT another, the count goes on" {
    if (!hvf.available) return error.SkipZigTest;
    const gpa = std.testing.allocator;
    try hvf.setup(std.testing.io);
    const c = try Core.init(gpa, std.testing.io, 64 * page, .hvf);
    defer c.deinit();
    defer c.threadExit();
    var body = try proto.Builder.init(gpa, .run, 0);
    defer body.deinit();
    var out = try proto.Builder.init(gpa, .event, 0);
    defer out.deinit();
    // b . (forever), with a 2 ms quantum.
    try codeRun(&body, 0x1000, 2 * std.time.ns_per_ms, std.mem.zeroes(kw.struct_kw_regs), &.{0x14000000});
    try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
    try std.testing.expectEqual(@as(u32, kw.KW_EV_BUDGET), std.mem.readInt(u32, out.list.items[4..8], .little));
    try std.testing.expectEqual(@as(u64, 0x400000), c.regs.pc);
    // No quantum: only INTERRUPT (from another thread, 5 ms later) ends it.
    try codeRun(&body, 0x1000, 0, std.mem.zeroes(kw.struct_kw_regs), &.{0x14000000});
    const t = try std.Thread.spawn(.{}, struct {
        fn f(core: *Core) void {
            std.Io.sleep(std.testing.io, .fromMilliseconds(5), .awake) catch {};
            @atomicStore(u32, core.irq, 1, .monotonic);
            core.kick();
        }
    }.f, .{c});
    try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
    t.join();
    try std.testing.expectEqual(@as(u32, kw.KW_EV_INTERRUPT), std.mem.readInt(u32, out.list.items[4..8], .little));
    try std.testing.expect(c.cpu.icount >= 5 * std.time.ns_per_ms);
}

test "hvf: code the guest rewrites runs as rewritten" {
    if (!hvf.available) return error.SkipZigTest;
    const gpa = std.testing.allocator;
    try hvf.setup(std.testing.io);
    const c = try Core.init(gpa, std.testing.io, 64 * page, .hvf);
    defer c.deinit();
    defer c.threadExit();
    var body = try proto.Builder.init(gpa, .run, 0);
    defer body.deinit();
    var out = try proto.Builder.init(gpa, .event, 0);
    defer out.deinit();
    var r = std.mem.zeroes(kw.struct_kw_regs);
    r.x[9] = 0x500000; // the rw page, made rwx below
    // Writes `mov x1, #7; ret` at x9, cleans and invalidates, calls it; then
    // `mov x1, #9` the same way.
    const mov_x1_7: u32 = 0xd28000e1;
    const ret_w: u32 = 0xd65f03c0;
    const prog = [_]u32{
        0x52800000 | (@as(u32, mov_x1_7 & 0xffff) << 5), // movz w0, #lo
        0x72a00000 | (@as(u32, mov_x1_7 >> 16) << 5), // movk w0, #hi, lsl 16
        0xb9000120, // str w0, [x9]
        0x52800000 | (@as(u32, ret_w & 0xffff) << 5),
        0x72a00000 | (@as(u32, ret_w >> 16) << 5),
        0xb9000520, // str w0, [x9, #4]
        0xd50b7b29, 0xd5033b9f, 0xd50b7529, 0xd5033b9f, 0xd5033fdf, // dc cvau; dsb; ic ivau; dsb; isb
        0xd63f0120, // blr x9
        0xaa0103e4, // mov x4, x1
        // Again with `mov x1, #9`, as __clear_cache does it with CTR_EL0.IDC = 1.
        0x52800000 | (@as(u32, 0xd2800121 & 0xffff) << 5),
        0x72a00000 | (@as(u32, 0xd2800121 >> 16) << 5),
        0xb9000120, // str w0, [x9]
        0xd5033b9f, 0xd50b7529, 0xd5033b9f, 0xd5033fdf, // dsb ish; ic ivau; dsb ish; isb (IDC = 1: no DC CVAU)
        0xd63f0120, // blr x9
        0xd53b0023, // mrs x3, ctr_el0
        0xd4000001, // svc #0
    };
    try codeRun(&body, 0x1000, 0, r, &prog);
    // Make the zero page rwx: its perm byte (after va 0x500000) is the second page's.
    const at = std.mem.lastIndexOf(u8, body.list.items, &std.mem.toBytes(@as(u64, 0x500000))).?;
    body.list.items[at + 8] = proto.perm_r | proto.perm_w | proto.perm_x;
    try c.run(std.testing.io, body.list.items[4..], &out, 0, no_dirty_frames);
    try std.testing.expectEqual(@as(u32, kw.KW_EV_SYSCALL), std.mem.readInt(u32, out.list.items[4..8], .little));
    try std.testing.expectEqual(@as(u64, 7), c.regs.x[4]);
    try std.testing.expectEqual(@as(u64, 9), c.regs.x[1]);
}
