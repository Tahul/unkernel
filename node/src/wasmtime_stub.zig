// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! wasmtime_exec.zig's interface in a kwnode built without -Dwasmtime:
//! there is no Wasmtime executor.

const std = @import("std");
const kw = @import("kw_h");

pub const available = false;

pub const Error = error{Unavailable};

pub const Options = struct {
    jit: bool = true,
    eager: bool = false,
    simd: bool = true,
    tail: bool = true,
    chain: bool = false,
    opt: bool = true,
};

pub fn init(_: u64, _: Options) Error!void {
    return error.Unavailable;
}

pub var recycle_after: u32 = 0;

pub const Cpu = struct {
    mem: []align(4096) u8,
    cpu: *kw.struct_kw_cpu,
    regs: *kw.struct_kw_regs,
    irq: *u32,

    pub fn create(_: std.mem.Allocator, _: u64) Error!*Cpu {
        return error.Unavailable;
    }
    pub fn destroy(_: *Cpu) void {}
    pub fn run(_: *Cpu) Error!u32 {
        return error.Unavailable;
    }
    pub fn setPgd(_: *Cpu, _: u64) Error!void {}
    pub fn flushAll(_: *Cpu) Error!void {}
    pub fn flushRange(_: *Cpu, _: u64, _: u64) Error!void {}
    pub fn clearReservation(_: *Cpu) Error!void {}
    pub fn full(_: *Cpu) bool {
        return false;
    }
    pub fn recycle(_: *Cpu) Error!void {}
};
