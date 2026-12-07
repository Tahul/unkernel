// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode's Wasmtime executor: a remote core's kwemu is the wasm64 build
//! with its JIT (exec_wasm.zig, embedded) in a Wasmtime store of its own,
//! and this file is the host of its JIT imports, as js/core/jit.ts is in a
//! browser. exec.zig keeps the shadow page tables, write tracking and
//! write-back natively, on bytes inside the store's linear memory: the
//! memory is reserved up front and never moves, so the slices and pointers
//! handed out stay valid for the store's life.

const std = @import("std");
const c = @import("wasmtime");
const kw = @import("kw_h");
const common = @import("wasmtime_common.zig");

pub const available = true;

const module_bytes = @import("kwnode_exec_wasm").bytes;

var engine: *c.wasm_engine_t = undefined;
var module: ?*c.wasmtime_module_t = null;
var caps: u32 = 0;

pub const Error = error{ Wasmtime, Trap, OutOfMemory, MissingExport };

const check = common.check;
const checkTrap = common.checkTrap;
const functype = common.functype;

/// Environment switches, for measurements: KWNODE_JIT=0 (kwemu's wasm build
/// without its JIT), KWNODE_JIT_SIMD=0, KWNODE_JIT_TAIL=0, KWNODE_JIT_CHAIN=1,
/// KWNODE_WASMTIME_OPT=0 (Cranelift without optimizations), KWNODE_JIT_EAGER=1
/// (compile every block at its first entry, for tests).
pub const Options = struct {
    jit: bool = true,
    eager: bool = false,
    simd: bool = true,
    tail: bool = true,
    chain: bool = false,
    opt: bool = true,
};

/// Compiles the executor module once for every core. `ram_max`: the most
/// frames one core may ask for (each store reserves that much address space).
pub fn init(ram_max: u64, o: Options) Error!void {
    const config = common.config(o.opt) orelse return error.Wasmtime;
    // The module's own data (struct kw_cpu is 9 MiB) and stack come first.
    c.wasmtime_config_memory_reservation_set(config, std.mem.alignForward(u64, ram_max, 65536) + (256 << 20));
    c.wasmtime_config_memory_may_move_set(config, false);
    var creator: c.wasmtime_memory_creator_t = .{ .env = null, .new_memory = newMemory, .finalizer = null };
    c.wasmtime_config_host_memory_creator_set(config, &creator);
    engine = c.wasm_engine_new_with_config(config) orelse return error.Wasmtime;
    var m: ?*c.wasmtime_module_t = null;
    try check(c.wasmtime_module_new(engine, module_bytes.ptr, module_bytes.len, &m), "executor module");
    module = m;
    const fused = o.simd and fusedFma();
    caps = (if (o.jit) @as(u32, 1) else 0) | (if (o.eager) @as(u32, 4) else 0) | 16 | (if (o.simd) @as(u32, 32) else 0) | (if (fused) @as(u32, 64) else 0) |
        (if (o.tail) @as(u32, 128) else 0) | (if (o.chain and o.tail) @as(u32, 512) else 0);
    // Compiling the module left ~100 MiB of freed heap with glibc's malloc.
    if (@import("builtin").target.isGnuLibC()) _ = malloc_trim(0);
}

extern "c" fn malloc_trim(pad: usize) c_int;

// test/kwemu-jit-host.mjs FMA_PROBE: f64x2/f32x4 relaxed_madd and
// relaxed_nmadd of three splatted scalars, lane 0 out; exports a, b (f64),
// c, d (f32).
fn fmaBody(comptime t: u8, comptime op: u8) [21]u8 {
    const splat: u8 = if (t == 0x7c) 0x14 else 0x13;
    const lane: u8 = if (t == 0x7c) 0x21 else 0x1f;
    return .{ 20, 0, 0x20, 0, 0xfd, splat, 0x20, 1, 0xfd, splat, 0x20, 2, 0xfd, splat, 0xfd, op, 2, 0xfd, lane, 0, 0x0b };
}
const fma_probe = [_]u8{ 0, 97, 115, 109, 1, 0, 0, 0, 1, 15, 2, 0x60, 3, 0x7c, 0x7c, 0x7c, 1, 0x7c, 0x60, 3, 0x7d, 0x7d, 0x7d, 1, 0x7d, 3, 5, 4, 0, 0, 1, 1, 7, 17, 4, 1, 97, 0, 0, 1, 98, 0, 1, 1, 99, 0, 2, 1, 100, 0, 3, 10, 85, 4 } ++
    fmaBody(0x7c, 0x87) ++ fmaBody(0x7c, 0x88) ++ fmaBody(0x7d, 0x85) ++ fmaBody(0x7d, 0x86);

/// Whether Cranelift fuses relaxed_madd here (x * x - y is 2^-54 and 2^-24
/// fused, 0 unfused): caps bit 6 claims it, and an unfused claim would
/// round the guest's FMLA differently.
fn fusedFma() bool {
    var m: ?*c.wasmtime_module_t = null;
    check(c.wasmtime_module_new(engine, &fma_probe, fma_probe.len, &m), "fma probe") catch return false;
    defer c.wasmtime_module_delete(m);
    const store = c.wasmtime_store_new(engine, null, null) orelse return false;
    defer c.wasmtime_store_delete(store);
    const ctx = c.wasmtime_store_context(store).?;
    var inst: c.wasmtime_instance_t = undefined;
    var trap: ?*c.wasm_trap_t = null;
    check(c.wasmtime_instance_new(ctx, m, null, 0, &inst, &trap), "fma probe") catch return false;
    checkTrap(trap, "fma probe") catch return false;
    const x: f64 = 1 + std.math.pow(f64, 2, -27);
    const y: f64 = 1 + std.math.pow(f64, 2, -26);
    const fx: f32 = 1 + std.math.pow(f32, 2, -12);
    const fy: f32 = 1 + std.math.pow(f32, 2, -11);
    const want64 = std.math.pow(f64, 2, -54);
    const want32 = std.math.pow(f32, 2, -24);
    const r = [4]?c.wasmtime_val_t{
        probe(ctx, &inst, "a", .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = x } }, .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = x } }, .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = -y } }),
        probe(ctx, &inst, "b", .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = x } }, .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = x } }, .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = y } }),
        probe(ctx, &inst, "c", .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = fx } }, .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = fx } }, .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = -fy } }),
        probe(ctx, &inst, "d", .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = fx } }, .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = fx } }, .{ .kind = c.WASMTIME_F32, .of = .{ .f32 = fy } }),
    };
    for (r) |v| if (v == null) return false;
    return r[0].?.of.f64 == want64 and r[1].?.of.f64 == -want64 and r[2].?.of.f32 == want32 and r[3].?.of.f32 == -want32;
}

fn probe(ctx: *c.wasmtime_context_t, inst: *c.wasmtime_instance_t, name: []const u8, a: c.wasmtime_val_t, b: c.wasmtime_val_t, d: c.wasmtime_val_t) ?c.wasmtime_val_t {
    var f: c.wasmtime_extern_t = undefined;
    if (!c.wasmtime_instance_export_get(ctx, inst, name.ptr, name.len, &f) or f.kind != c.WASMTIME_EXTERN_FUNC) return null;
    var args = [3]c.wasmtime_val_t{ a, b, d };
    var res: c.wasmtime_val_t = undefined;
    var trap: ?*c.wasm_trap_t = null;
    check(c.wasmtime_func_call(ctx, &f.of.func, &args, 3, &res, 1, &trap), "fma probe") catch return null;
    checkTrap(trap, "fma probe") catch return null;
    return res;
}

const Stats = struct { compiles: u64 = 0, failures: u64 = 0, frees: u64 = 0, bytes: u64 = 0, ns: u64 = 0 };

/// A core's linear memory, mapped here rather than by its store, so that
/// a new store (`Cpu.recycle`) takes it over with its contents in place and
/// every pointer into it (the interrupt word that other threads write)
/// stays valid for the core's life.
const Backing = struct {
    map: []align(std.heap.page_size_min) u8 = &.{},
    /// Bytes the memory may grow to (it never moves).
    reserved: usize = 0,
    size: usize = 0,
};

/// The Backing of the instance being created on this thread.
threadlocal var pending: ?*Backing = null;

extern "c" fn mprotect(addr: *anyopaque, len: usize, prot: c_int) c_int;

fn newMemory(_: ?*anyopaque, req: [*c]const c.wasmtime_memory_request_t, ret: [*c]c.wasmtime_linear_memory_t) callconv(.c) ?*c.wasmtime_error_t {
    const b = pending orelse return c.wasmtime_error_new("kwnode: a memory outside a core");
    const r = req.*;
    if (b.map.len == 0) {
        const reserved = std.mem.alignForward(usize, @max(r.reserved_size_in_bytes, r.minimum), std.heap.page_size_min);
        b.map = std.posix.mmap(null, reserved + r.guard_size_in_bytes, .{}, .{ .TYPE = .PRIVATE, .ANONYMOUS = true, .NORESERVE = true }, -1, 0) catch
            return c.wasmtime_error_new("kwnode: cannot reserve the core's memory");
        b.reserved = reserved;
        if (growMemory(b, r.minimum)) |e| return e;
    } else if (r.minimum > b.reserved) return c.wasmtime_error_new("kwnode: the core's memory is too small");
    ret.* = .{ .env = b, .get_memory = getMemory, .grow_memory = growMemory, .finalizer = null };
    return null;
}

fn getMemory(env: ?*anyopaque, size: [*c]usize, capacity: [*c]usize) callconv(.c) [*c]u8 {
    const b: *Backing = @ptrCast(@alignCast(env));
    size.* = b.size;
    capacity.* = b.reserved;
    return b.map.ptr;
}

fn growMemory(env: ?*anyopaque, new_size: usize) callconv(.c) ?*c.wasmtime_error_t {
    const b: *Backing = @ptrCast(@alignCast(env));
    if (new_size <= b.size) return null;
    if (new_size > b.reserved) return c.wasmtime_error_new("kwnode: the core's memory is full");
    const from = std.mem.alignBackward(usize, b.size, std.heap.page_size_min);
    const to = std.mem.alignForward(usize, new_size, std.heap.page_size_min);
    if (mprotect(b.map.ptr + from, to - from, 3) != 0) return c.wasmtime_error_new("kwnode: mprotect");
    b.size = new_size;
    return null;
}

/// Compiled modules a store holds (live or freed) before `recycle`: a store
/// frees its instances only when it is deleted, about 35 KiB each.
pub const recycle_default: u32 = 2048;
pub var recycle_after: u32 = recycle_default;

/// One core's store: kwemu's instance, its memory and its compiled modules.
pub const Cpu = struct {
    gpa: std.mem.Allocator,
    backing: Backing = .{},
    store: ?*c.wasmtime_store_t = null,
    ctx: *c.wasmtime_context_t = undefined,
    linker: ?*c.wasmtime_linker_t = null,
    linker_jit: ?*c.wasmtime_linker_t = null,
    inst: c.wasmtime_instance_t = undefined,
    memory: c.wasmtime_memory_t = undefined,
    table: c.wasmtime_table_t = undefined,
    f_run: c.wasmtime_func_t = undefined,
    f_set_pgd: c.wasmtime_func_t = undefined,
    f_flush_all: c.wasmtime_func_t = undefined,
    f_flush_range: c.wasmtime_func_t = undefined,
    f_clear: c.wasmtime_func_t = undefined,
    /// The function each slot held before its first compile (kw_host_jit_free puts it back).
    saved: std.AutoHashMapUnmanaged(u32, c.wasmtime_val_t) = .empty,
    /// Instances of compiled modules in this store.
    instances: u32 = 0,
    stats: Stats = .{},
    recycles: u32 = 0,
    /// jit.ts's hysteresis: whether compiles are judged slow.
    slow: bool = false,
    /// Where the frames start: below are the module's data, stack, struct
    /// kw_cpu, regs and interrupt word.
    base: usize = 0,
    irq_at: usize = 0,
    /// The core's frames, struct kw_cpu, regs and interrupt word, in the store's memory.
    mem: []align(4096) u8 = undefined,
    cpu: *kw.struct_kw_cpu = undefined,
    regs: *kw.struct_kw_regs = undefined,
    irq: *u32 = undefined,

    pub fn create(gpa: std.mem.Allocator, frames: u64) Error!*Cpu {
        const w = try gpa.create(Cpu);
        w.* = .{ .gpa = gpa };
        errdefer w.destroy();
        try w.instantiate();
        const base = try w.call(try w.func(&w.inst, "kwx_init"), &.{frames});
        if (base == 0) return error.OutOfMemory;
        const cpu_at = try w.call(try w.func(&w.inst, "kwx_cpu"), &.{});
        const regs_at = try w.call(try w.func(&w.inst, "kwx_regs"), &.{});
        const irq_at = try w.call(try w.func(&w.inst, "kwx_irq"), &.{});
        if (base + frames > w.backing.size) return error.OutOfMemory;
        const data = w.backing.map.ptr;
        w.base = @intCast(base);
        w.irq_at = @intCast(irq_at);
        w.mem = @alignCast(data[w.base..][0..@intCast(frames)]);
        w.cpu = @ptrCast(@alignCast(data + @as(usize, @intCast(cpu_at))));
        w.regs = @ptrCast(@alignCast(data + @as(usize, @intCast(regs_at))));
        w.irq = @ptrCast(@alignCast(data + w.irq_at));
        return w;
    }

    pub fn destroy(w: *Cpu) void {
        const s = w.stats;
        if (s.compiles != 0) std.debug.print("kwnode: core JIT: {d} compiles ({d} failed), {d} frees, {d} KiB, {d} ms compiling, {d} recycles\n", .{ s.compiles, s.failures, s.frees, s.bytes >> 10, s.ns / std.time.ns_per_ms, w.recycles });
        w.dropStore();
        if (w.backing.map.len != 0) std.posix.munmap(w.backing.map);
        w.saved.deinit(w.gpa);
        w.gpa.destroy(w);
    }

    fn dropStore(w: *Cpu) void {
        if (w.linker) |l| c.wasmtime_linker_delete(l);
        if (w.linker_jit) |l| c.wasmtime_linker_delete(l);
        if (w.store) |s| c.wasmtime_store_delete(s);
        w.linker = null;
        w.linker_jit = null;
        w.store = null;
        w.saved.clearRetainingCapacity();
        w.instances = 0;
    }

    /// A new store with kwemu's instance on `backing`.
    fn instantiate(w: *Cpu) Error!void {
        const m = module orelse return error.Wasmtime;
        w.store = c.wasmtime_store_new(engine, w, null) orelse return error.Wasmtime;
        w.ctx = c.wasmtime_store_context(w.store).?;
        w.linker = c.wasmtime_linker_new(engine).?;
        w.linker_jit = c.wasmtime_linker_new(engine).?;
        const I32 = c.WASM_I32;
        const I64 = c.WASM_I64;
        const defs = [_]struct { []const u8, *c.wasm_functype_t, c.wasmtime_func_callback_t }{
            .{ "kw_host_jit_caps", functype(&.{}, &.{I32}), hostCaps },
            .{ "kw_host_jit_compile", functype(&.{ I64, I64, I32, I32 }, &.{I32}), hostCompile },
            .{ "kw_host_jit_free", functype(&.{I32}, &.{}), hostFree },
        };
        for (defs) |d| {
            defer c.wasm_functype_delete(d[1]);
            try check(c.wasmtime_linker_define_func(w.linker, "unkernel", 8, d[0].ptr, d[0].len, d[1], d[2], null, null), "define");
        }
        var trap: ?*c.wasm_trap_t = null;
        pending = &w.backing;
        defer pending = null;
        try check(c.wasmtime_linker_instantiate(w.linker, w.ctx, m, &w.inst, &trap), "executor instance");
        try checkTrap(trap, "executor instance");

        var ext: c.wasmtime_extern_t = undefined;
        if (!w.exportGet(&w.inst, "memory", &ext)) return error.MissingExport;
        w.memory = ext.of.memory;
        try check(c.wasmtime_linker_define(w.linker_jit, w.ctx, "env", 3, "memory", 6, &ext), "env.memory");
        if (!w.exportGet(&w.inst, "__indirect_function_table", &ext)) return error.MissingExport;
        w.table = ext.of.table;
        try check(c.wasmtime_linker_define(w.linker_jit, w.ctx, "env", 3, "table", 5, &ext), "env.table");
        w.f_run = try w.func(&w.inst, "kwx_run");
        w.f_set_pgd = try w.func(&w.inst, "kwx_set_pgd");
        w.f_flush_all = try w.func(&w.inst, "kwx_flush_all");
        w.f_flush_range = try w.func(&w.inst, "kwx_flush_range");
        w.f_clear = try w.func(&w.inst, "kwx_clear_reservation");
    }

    /// Whether the store holds so many compiled modules that `recycle` should run.
    pub fn full(w: *Cpu) bool {
        return recycle_after != 0 and w.instances >= recycle_after;
    }

    /// Replaces the store by a new one on the same memory, which frees every
    /// compiled module: the new instance's data segments are written over
    /// the old statics, which are put back (all but the interrupt word,
    /// which another thread may have set meanwhile), and kw_host_reset
    /// drops the old instance's compiled and decoded code. Between kw_run
    /// calls only.
    pub fn recycle(w: *Cpu) Error!void {
        const keep = try w.gpa.alloc(u8, w.base);
        defer w.gpa.free(keep);
        const data = w.backing.map.ptr;
        @memcpy(keep, data[0..w.base]);
        w.dropStore();
        try w.instantiate();
        @memcpy(data[0..w.irq_at], keep[0..w.irq_at]);
        @memcpy(data[w.irq_at + 4 .. w.base], keep[w.irq_at + 4 ..]);
        _ = try w.call(try w.func(&w.inst, "kwx_host_reset"), &.{});
        w.recycles += 1;
    }

    fn exportGet(w: *Cpu, inst: *c.wasmtime_instance_t, name: []const u8, ext: *c.wasmtime_extern_t) bool {
        return c.wasmtime_instance_export_get(w.ctx, inst, name.ptr, name.len, ext);
    }

    fn func(w: *Cpu, inst: *c.wasmtime_instance_t, name: []const u8) Error!c.wasmtime_func_t {
        var ext: c.wasmtime_extern_t = undefined;
        if (!w.exportGet(inst, name, &ext) or ext.kind != c.WASMTIME_EXTERN_FUNC) return error.MissingExport;
        return ext.of.func;
    }

    /// Calls an export whose parameters are all i64 and whose result, if
    /// any, is an integer (returned as u64; 0 without one).
    fn call(w: *Cpu, f: c.wasmtime_func_t, args: []const u64) Error!u64 {
        var raw: [4]c.wasmtime_val_raw_t = undefined;
        raw[0] = .{ .i64 = 0 };
        for (args, 0..) |a, i| raw[i] = .{ .i64 = @bitCast(a) };
        var trap: ?*c.wasm_trap_t = null;
        try check(c.wasmtime_func_call_unchecked(w.ctx, &f, &raw, raw.len, &trap), "call");
        try checkTrap(trap, "kwemu");
        return @bitCast(raw[0].i64);
    }

    pub fn run(w: *Cpu) Error!u32 {
        return @truncate(try w.call(w.f_run, &.{}));
    }
    pub fn setPgd(w: *Cpu, pgd: u64) Error!void {
        _ = try w.call(w.f_set_pgd, &.{pgd});
    }
    pub fn flushAll(w: *Cpu) Error!void {
        _ = try w.call(w.f_flush_all, &.{});
    }
    pub fn flushRange(w: *Cpu, start: u64, end: u64) Error!void {
        _ = try w.call(w.f_flush_range, &.{ start, end });
    }
    pub fn clearReservation(w: *Cpu) Error!void {
        _ = try w.call(w.f_clear, &.{});
    }

    fn compile(w: *Cpu, ptr: usize, len: usize, slot: u32) Error!void {
        // The bytes are in the emit buffer, which the next compile reuses;
        // Wasmtime copies what it needs.
        const bytes = c.wasmtime_memory_data(w.ctx, &w.memory)[ptr..][0..len];
        w.stats.bytes += len;
        var m: ?*c.wasmtime_module_t = null;
        try check(c.wasmtime_module_new(engine, bytes.ptr, len, &m), "jit module");
        defer c.wasmtime_module_delete(m);
        var inst: c.wasmtime_instance_t = undefined;
        var trap: ?*c.wasm_trap_t = null;
        try check(c.wasmtime_linker_instantiate(w.linker_jit, w.ctx, m, &inst, &trap), "jit instance");
        w.instances += 1;
        try checkTrap(trap, "jit instance");
        const f = try w.func(&inst, "f");
        if (!w.saved.contains(slot)) {
            var old: c.wasmtime_val_t = undefined;
            if (!c.wasmtime_table_get(w.ctx, &w.table, slot, &old)) return error.MissingExport;
            try w.saved.put(w.gpa, slot, old);
        }
        var val: c.wasmtime_val_t = .{ .kind = c.WASMTIME_FUNCREF, .of = .{ .funcref = f } };
        try check(c.wasmtime_table_set(w.ctx, &w.table, slot, &val), "table.set");
    }

    /// kw_host_jit_compile's result for a compile that worked (jit.ts
    /// `#cost`): 0 for the first 64, then 2 while compiles cost 68 µs per
    /// KiB or more (back below 54), else 1.
    fn cost(w: *Cpu) i32 {
        if (w.stats.compiles < 64 or w.stats.bytes == 0) return 0;
        const us_per_kib = @as(f64, @floatFromInt(w.stats.ns)) / 1000 / (@as(f64, @floatFromInt(w.stats.bytes)) / 1024);
        w.slow = us_per_kib >= @as(f64, if (w.slow) 54 else 68);
        return if (w.slow) 2 else 1;
    }
};

fn cpuOf(caller: ?*c.wasmtime_caller_t) *Cpu {
    return @ptrCast(@alignCast(c.wasmtime_context_get_data(c.wasmtime_caller_context(caller))));
}

fn nowNs() u64 {
    var ts: std.posix.timespec = undefined;
    _ = std.posix.system.clock_gettime(.MONOTONIC, &ts);
    return @as(u64, @intCast(ts.sec)) * std.time.ns_per_s + @as(u64, @intCast(ts.nsec));
}

fn hostCaps(_: ?*anyopaque, _: ?*c.wasmtime_caller_t, _: [*c]const c.wasmtime_val_t, _: usize, res: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    res[0] = .{ .kind = c.WASMTIME_I32, .of = .{ .i32 = @bitCast(caps) } };
    return null;
}

fn hostCompile(_: ?*anyopaque, caller: ?*c.wasmtime_caller_t, args: [*c]const c.wasmtime_val_t, _: usize, res: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    const w = cpuOf(caller);
    const t0 = nowNs();
    // Cranelift compiles in wasmtime_module_new: no first-call compile to
    // pull into the window (flags bit 0 is not needed here).
    const r = w.compile(@intCast(args[0].of.i64), @intCast(args[1].of.i64), @bitCast(args[2].of.i32));
    w.stats.ns += nowNs() - t0;
    var result: i32 = -1;
    if (r) {
        w.stats.compiles += 1;
        result = w.cost();
    } else |_| w.stats.failures += 1;
    res[0] = .{ .kind = c.WASMTIME_I32, .of = .{ .i32 = result } };
    return null;
}

fn hostFree(_: ?*anyopaque, caller: ?*c.wasmtime_caller_t, args: [*c]const c.wasmtime_val_t, _: usize, _: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    const w = cpuOf(caller);
    const slot: u32 = @bitCast(args[0].of.i32);
    w.stats.frees += 1;
    if (w.saved.fetchRemove(slot)) |kv| {
        var v = kv.value;
        _ = c.wasmtime_table_set(w.ctx, &w.table, slot, &v);
    }
    return null;
}
