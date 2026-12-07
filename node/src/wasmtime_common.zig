// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! What kwnode's Wasmtime executor (wasmtime_exec.zig) and kwemu-wasmtime
//! (wasmtime_host.zig) share: the engine's features, function types and
//! error reports. Any thread.

const std = @import("std");
const c = @import("wasmtime");

/// A config with what kwemu's wasm64 build and its JIT's modules use.
pub fn config(opt: bool) ?*c.wasm_config_t {
    const cfg = c.wasm_config_new() orelse return null;
    c.wasmtime_config_wasm_memory64_set(cfg, true);
    c.wasmtime_config_wasm_tail_call_set(cfg, true);
    c.wasmtime_config_wasm_simd_set(cfg, true);
    c.wasmtime_config_wasm_relaxed_simd_set(cfg, true);
    c.wasmtime_config_wasm_bulk_memory_set(cfg, true);
    c.wasmtime_config_cranelift_opt_level_set(cfg, if (opt) c.WASMTIME_OPT_LEVEL_SPEED else c.WASMTIME_OPT_LEVEL_NONE);
    return cfg;
}

fn report(what: []const u8, msg: *c.wasm_byte_vec_t) void {
    std.debug.print("wasmtime: {s}: {s}\n", .{ what, msg.data[0..msg.size] });
    c.wasm_byte_vec_delete(msg);
}

/// Reports and frees `err`, if any.
pub fn check(err: ?*c.wasmtime_error_t, what: []const u8) error{Wasmtime}!void {
    const e = err orelse return;
    var msg: c.wasm_byte_vec_t = undefined;
    c.wasmtime_error_message(e, &msg);
    report(what, &msg);
    c.wasmtime_error_delete(e);
    return error.Wasmtime;
}

/// Reports and frees `trap`, if any.
pub fn checkTrap(trap: ?*c.wasm_trap_t, what: []const u8) error{Trap}!void {
    const t = trap orelse return;
    var msg: c.wasm_byte_vec_t = undefined;
    c.wasm_trap_message(t, &msg);
    report(what, &msg);
    c.wasm_trap_delete(t);
    return error.Trap;
}

pub fn functype(params: []const c.wasm_valkind_t, results: []const c.wasm_valkind_t) *c.wasm_functype_t {
    var p: c.wasm_valtype_vec_t = undefined;
    var r: c.wasm_valtype_vec_t = undefined;
    c.wasm_valtype_vec_new_uninitialized(&p, params.len);
    for (params, 0..) |k, i| p.data[i] = c.wasm_valtype_new(k);
    c.wasm_valtype_vec_new_uninitialized(&r, results.len);
    for (results, 0..) |k, i| r.data[i] = c.wasm_valtype_new(k);
    return c.wasm_functype_new(&p, &r).?;
}
