// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwemu's wasm build with its JIT on Wasmtime instead of V8: the host side
//! of the JIT imports (as test/kwemu-jit-host.mjs does on V8) for the
//! wasm64 harness, so that a kwnode executor can run kwemu's JIT without
//! Node (node/README.md, Executors).
//!
//!   kwemu-wasmtime [--stats] [--no-jit] kwemu-harness-jit.wasm guest.elf [args...]
//!
//! KWEMU_JIT_SIMD=0, KWEMU_JIT_TAIL=0 turn those caps off; KWEMU_JIT_FMA=1
//! claims fused relaxed multiply-adds (not probed here). KWEMU_WASMTIME_OPT=0
//! compiles without Cranelift's optimizations, KWEMU_WASMTIME_WINCH=1 with
//! Winch, KWEMU_JIT_CHAIN=1 turns chaining on.

const std = @import("std");
const c = @import("wasmtime");
const common = @import("wasmtime_common.zig");

var io: std.Io = undefined;
var engine: *c.wasm_engine_t = undefined;
var linker_jit: *c.wasmtime_linker_t = undefined;
var memory: c.wasmtime_memory_t = undefined;
var table: c.wasmtime_table_t = undefined;
var caps: u32 = 0;
var saved: std.AutoHashMapUnmanaged(u32, c.wasmtime_val_t) = .empty;
var gpa: std.mem.Allocator = undefined;
var stats = struct { compiles: u64 = 0, failures: u64 = 0, bytes: u64 = 0, ns: u64 = 0, new_ns: u64 = 0 }{};

fn out(fd: i32, s: []const u8) void {
    const f = if (fd == 2) std.Io.File.stderr() else std.Io.File.stdout();
    f.writeStreamingAll(io, s) catch {};
}

const check = common.check;
const functype = common.functype;

fn ctxOf(caller: ?*c.wasmtime_caller_t) *c.wasmtime_context_t {
    return c.wasmtime_caller_context(caller).?;
}

fn memData(ctx: *c.wasmtime_context_t) [*]u8 {
    return c.wasmtime_memory_data(ctx, &memory);
}

fn hostWrite(_: ?*anyopaque, caller: ?*c.wasmtime_caller_t, args: [*c]const c.wasmtime_val_t, _: usize, _: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    const ctx = ctxOf(caller);
    const ptr: usize = @intCast(args[1].of.i64);
    const len: usize = @intCast(args[2].of.i64);
    out(args[0].of.i32, memData(ctx)[ptr..][0..len]);
    return null;
}

fn hostNow(_: ?*anyopaque, _: ?*c.wasmtime_caller_t, _: [*c]const c.wasmtime_val_t, _: usize, res: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    res[0] = .{ .kind = c.WASMTIME_F64, .of = .{ .f64 = @floatFromInt(std.Io.Clock.awake.now(io).toNanoseconds()) } };
    return null;
}

fn jitCaps(_: ?*anyopaque, _: ?*c.wasmtime_caller_t, _: [*c]const c.wasmtime_val_t, _: usize, res: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    res[0] = .{ .kind = c.WASMTIME_I32, .of = .{ .i32 = @bitCast(caps) } };
    return null;
}

fn jitCompile(_: ?*anyopaque, caller: ?*c.wasmtime_caller_t, args: [*c]const c.wasmtime_val_t, _: usize, res: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    const t0 = std.Io.Clock.awake.now(io).toNanoseconds();
    const r = compile(ctxOf(caller), @intCast(args[0].of.i64), @intCast(args[1].of.i64), @bitCast(args[2].of.i32));
    stats.ns += @intCast(std.Io.Clock.awake.now(io).toNanoseconds() - t0);
    if (r) stats.compiles += 1 else |_| stats.failures += 1;
    res[0] = .{ .kind = c.WASMTIME_I32, .of = .{ .i32 = if (r) 0 else |_| -1 } };
    return null;
}

fn compile(ctx: *c.wasmtime_context_t, ptr: usize, len: usize, slot: u32) !void {
    // The module's bytes live in guest-visible memory that the next compile
    // reuses; Wasmtime copies what it needs while compiling.
    const bytes = memData(ctx)[ptr..][0..len];
    stats.bytes += len;
    var module: ?*c.wasmtime_module_t = null;
    const t0 = std.Io.Clock.awake.now(io).toNanoseconds();
    try check(c.wasmtime_module_new(engine, bytes.ptr, len, &module), "jit module");
    stats.new_ns += @intCast(std.Io.Clock.awake.now(io).toNanoseconds() - t0);
    defer c.wasmtime_module_delete(module);
    var inst: c.wasmtime_instance_t = undefined;
    var trap: ?*c.wasm_trap_t = null;
    try check(c.wasmtime_linker_instantiate(linker_jit, ctx, module, &inst, &trap), "jit instance");
    if (trap != null) return error.Trap;
    var f: c.wasmtime_extern_t = undefined;
    if (!c.wasmtime_instance_export_get(ctx, &inst, "f", 1, &f) or f.kind != c.WASMTIME_EXTERN_FUNC) return error.NoF;
    if (!saved.contains(slot)) {
        var old: c.wasmtime_val_t = undefined;
        if (!c.wasmtime_table_get(ctx, &table, slot, &old)) return error.BadSlot;
        try saved.put(gpa, slot, old);
    }
    var val: c.wasmtime_val_t = .{ .kind = c.WASMTIME_FUNCREF, .of = .{ .funcref = f.of.func } };
    try check(c.wasmtime_table_set(ctx, &table, slot, &val), "table.set");
    // flags bit 0: f(0, 0, 0, 0) returns 0 at once; calling it here keeps
    // the first call's cost inside the compile, as jit.ts does on V8.
    var a: [4]c.wasmtime_val_t = @splat(.{ .kind = c.WASMTIME_I64, .of = .{ .i64 = 0 } });
    var r: c.wasmtime_val_t = undefined;
    try check(c.wasmtime_func_call(ctx, &f.of.func, &a, 4, &r, 1, &trap), "f(0)");
}

fn jitFree(_: ?*anyopaque, caller: ?*c.wasmtime_caller_t, args: [*c]const c.wasmtime_val_t, _: usize, _: [*c]c.wasmtime_val_t, _: usize) callconv(.c) ?*c.wasm_trap_t {
    const slot: u32 = @bitCast(args[0].of.i32);
    if (saved.fetchRemove(slot)) |kv| {
        var v = kv.value;
        _ = c.wasmtime_table_set(ctxOf(caller), &table, slot, &v);
    }
    return null;
}

pub fn main(init: std.process.Init) !u8 {
    io = init.io;
    gpa = init.gpa;
    const env = init.environ_map;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    var show_stats = false;
    var jit = true;
    var i: usize = 1;
    while (i < args.len and std.mem.startsWith(u8, args[i], "--")) : (i += 1) {
        if (std.mem.eql(u8, args[i], "--stats")) show_stats = true;
        if (std.mem.eql(u8, args[i], "--no-jit")) jit = false;
    }
    if (i + 2 > args.len) {
        out(2, "usage: kwemu-wasmtime [--stats] [--no-jit] kwemu-harness-jit.wasm guest.elf [args...]\n");
        return 2;
    }
    const simd = !std.mem.eql(u8, env.get("KWEMU_JIT_SIMD") orelse "", "0");
    const tail = !std.mem.eql(u8, env.get("KWEMU_JIT_TAIL") orelse "", "0");
    const fma = std.mem.eql(u8, env.get("KWEMU_JIT_FMA") orelse "", "1");
    const chain = std.mem.eql(u8, env.get("KWEMU_JIT_CHAIN") orelse "", "1");
    caps = (if (jit) @as(u32, 1) else 0) | 16 | (if (simd) @as(u32, 32) else 0) | (if (simd and fma) @as(u32, 64) else 0) | (if (tail) @as(u32, 128) else 0) | (if (chain and tail) @as(u32, 512) else 0);

    const wasm = try std.Io.Dir.cwd().readFileAlloc(io, args[i], gpa, .limited(64 << 20));
    const elf = try std.Io.Dir.cwd().readFileAlloc(io, args[i + 1], gpa, .limited(64 << 20));

    const config = common.config(!std.mem.eql(u8, env.get("KWEMU_WASMTIME_OPT") orelse "", "0")).?;
    if (std.mem.eql(u8, env.get("KWEMU_WASMTIME_WINCH") orelse "", "1")) c.wasmtime_config_strategy_set(config, c.WASMTIME_STRATEGY_WINCH);
    if (std.mem.eql(u8, env.get("KWEMU_WASMTIME_PARALLEL") orelse "", "0")) c.wasmtime_config_parallel_compilation_set(config, false);
    // KWEMU_WASMTIME_FLAGS=name=value,...: Cranelift settings (cranelift_flag_set).
    if (env.get("KWEMU_WASMTIME_FLAGS")) |flags| {
        var it = std.mem.splitScalar(u8, flags, ',');
        while (it.next()) |kv| {
            const eq = std.mem.indexOfScalar(u8, kv, '=') orelse continue;
            const k = try gpa.dupeZ(u8, kv[0..eq]);
            const v = try gpa.dupeZ(u8, kv[eq + 1 ..]);
            c.wasmtime_config_cranelift_flag_set(config, k.ptr, v.ptr);
        }
    }
    engine = c.wasm_engine_new_with_config(config).?;
    const store = c.wasmtime_store_new(engine, null, null).?;
    const ctx = c.wasmtime_store_context(store).?;

    var module: ?*c.wasmtime_module_t = null;
    try check(c.wasmtime_module_new(engine, wasm.ptr, wasm.len, &module), "harness module");
    const linker = c.wasmtime_linker_new(engine).?;
    const I32 = c.WASM_I32;
    const I64 = c.WASM_I64;
    const defs = [_]struct { []const u8, []const u8, *c.wasm_functype_t, c.wasmtime_func_callback_t }{
        .{ "env", "host_write", functype(&.{ I32, I64, I64 }, &.{}), hostWrite },
        .{ "env", "host_now_ns", functype(&.{}, &.{c.WASM_F64}), hostNow },
        .{ "unkernel", "kw_host_jit_caps", functype(&.{}, &.{I32}), jitCaps },
        .{ "unkernel", "kw_host_jit_compile", functype(&.{ I64, I64, I32, I32 }, &.{I32}), jitCompile },
        .{ "unkernel", "kw_host_jit_free", functype(&.{I32}, &.{}), jitFree },
    };
    for (defs) |d| try check(c.wasmtime_linker_define_func(linker, d[0].ptr, d[0].len, d[1].ptr, d[1].len, d[2], d[3], null, null), "define");
    var inst: c.wasmtime_instance_t = undefined;
    var trap: ?*c.wasm_trap_t = null;
    try check(c.wasmtime_linker_instantiate(linker, ctx, module, &inst, &trap), "harness instance");

    var ext: c.wasmtime_extern_t = undefined;
    if (!c.wasmtime_instance_export_get(ctx, &inst, "memory", 6, &ext)) return error.NoMemory;
    memory = ext.of.memory;
    linker_jit = c.wasmtime_linker_new(engine).?;
    try check(c.wasmtime_linker_define(linker_jit, ctx, "env", 3, "memory", 6, &ext), "env.memory");
    if (!c.wasmtime_instance_export_get(ctx, &inst, "__indirect_function_table", 25, &ext)) return error.NoTable;
    table = ext.of.table;
    try check(c.wasmtime_linker_define(linker_jit, ctx, "env", 3, "table", 5, &ext), "env.table");

    // ELF image, then the NUL-separated argv (argv[0] = the guest's path).
    var buf_len: usize = elf.len;
    for (args[i + 1 ..]) |a| buf_len += a.len + 1;
    var f: c.wasmtime_extern_t = undefined;
    if (!c.wasmtime_instance_export_get(ctx, &inst, "kwh_buf", 7, &f)) return error.NoBuf;
    var a1 = [_]c.wasmtime_val_t{.{ .kind = c.WASMTIME_I64, .of = .{ .i64 = @intCast(buf_len) } }};
    var r1: c.wasmtime_val_t = undefined;
    try check(c.wasmtime_func_call(ctx, &f.of.func, &a1, 1, &r1, 1, &trap), "kwh_buf");
    const base: usize = @intCast(r1.of.i64);
    if (base == 0) return error.GuestTooLarge;
    const mem = memData(ctx);
    @memcpy(mem[base..][0..elf.len], elf);
    var at = base + elf.len;
    for (args[i + 1 ..]) |a| {
        @memcpy(mem[at..][0..a.len], a);
        mem[at + a.len] = 0;
        at += a.len + 1;
    }
    if (!c.wasmtime_instance_export_get(ctx, &inst, "kwh_run", 7, &f)) return error.NoRun;
    var a3 = [_]c.wasmtime_val_t{
        .{ .kind = c.WASMTIME_I64, .of = .{ .i64 = @intCast(elf.len) } },
        .{ .kind = c.WASMTIME_I64, .of = .{ .i64 = @intCast(buf_len - elf.len) } },
        .{ .kind = c.WASMTIME_I32, .of = .{ .i32 = if (show_stats) 1 else 0 } },
    };
    var r3: c.wasmtime_val_t = undefined;
    try check(c.wasmtime_func_call(ctx, &f.of.func, &a3, 3, &r3, 1, &trap), "kwh_run");
    if (trap) |t| {
        var msg: c.wasm_byte_vec_t = undefined;
        c.wasm_trap_message(t, &msg);
        out(2, "trap: ");
        out(2, msg.data[0..msg.size]);
        out(2, "\n");
        return 134;
    }
    if (show_stats) {
        var b: [256]u8 = undefined;
        out(2, std.fmt.bufPrint(&b, "[wasmtime] compiles={d} failures={d} bytes={d} compile_ms={d} module_new_ms={d}\n", .{ stats.compiles, stats.failures, stats.bytes, stats.ns / std.time.ns_per_ms, stats.new_ns / std.time.ns_per_ms }) catch "");
    }
    return @intCast(@as(u32, @bitCast(r3.of.i32)) & 0xff);
}
