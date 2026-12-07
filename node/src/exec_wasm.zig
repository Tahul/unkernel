// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The wasm64 side of kwnode's Wasmtime executor (wasmtime_exec.zig): kwemu
//! with its JIT, one instance per remote core. The core's frames, struct
//! kw_cpu, kw_regs and interrupt word live in this instance's memory; the
//! node (exec.zig) writes page tables and pages there directly and calls
//! the kw_* entry points through the exports below.
//!
//! Imports: unkernel.kw_host_jit_{caps,compile,free} (include/kw_emu.h).

const std = @import("std");
const kw = @import("kw_h");

pub const panic = std.debug.FullPanic(struct {
    fn f(_: []const u8, _: ?usize) noreturn {
        @trap();
    }
}.f);

/// The physical address of the first frame (exec.zig's pa_base).
const pa_base: u64 = 0x8000_0000;

var cpu_block: [kw.KW_CPU_SIZE]u8 align(64) = undefined;
var regs: kw.struct_kw_regs = undefined;
var irq: u32 = 0;

fn cpu() *kw.struct_kw_cpu {
    return @ptrCast(&cpu_block);
}

/// Grows the memory by `frames` bytes for the core's frames and sets the
/// CPU up on them; returns the frames' address, 0 if the memory cannot grow.
export fn kwx_init(frames: u64) u64 {
    const old = @wasmMemoryGrow(0, @intCast((frames + 65535) / 65536));
    if (old < 0) return 0;
    const base: u64 = @as(u64, @intCast(old)) * 65536;
    kw.kw_cpu_init(cpu());
    cpu().phys_base = base -% pa_base;
    cpu().irq_pending = &irq;
    return base;
}

export fn kwx_cpu() u64 {
    return @intFromPtr(&cpu_block);
}
export fn kwx_regs() u64 {
    return @intFromPtr(&regs);
}
export fn kwx_irq() u64 {
    return @intFromPtr(&irq);
}
export fn kwx_run() u32 {
    return kw.kw_run(cpu(), &regs);
}
export fn kwx_set_pgd(pgd: u64) void {
    kw.kw_set_pgd(cpu(), pgd);
}
export fn kwx_flush_all() void {
    kw.kw_flush_tlb_all(cpu());
}
export fn kwx_flush_range(start: u64, end: u64) void {
    kw.kw_flush_tlb_range(cpu(), start, end);
}
export fn kwx_clear_reservation() void {
    kw.kw_clear_reservation(cpu());
}
/// A new instance on the same memory (wasmtime_exec.zig `recycle`).
export fn kwx_host_reset() void {
    kw.kw_host_reset(cpu());
}
