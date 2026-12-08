// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The Hypervisor.framework executor (macOS on Apple Silicon; node/README.md,
//! Executors): a remote core's user code runs on the CPU itself, at EL0 of a
//! vCPU, under the core's own ARMv8 page tables (exec.zig builds them in the
//! `.arm` format), instead of in kwemu. This file is the mechanism; exec.zig
//! decides what an exit means.
//!
//! One VM per process (the framework's rule): every core maps its frames
//! (Core.mem) at its own IPA range (`mapFrames`), and the core's physical
//! addresses ARE those IPAs, so its page tables point at them directly.
//!
//! EL1 belongs to kwnode and holds no state. Each core keeps a stub page and
//! a stack page, mapped through TTBR1 at `stub_va` (the upper half: no user
//! address reaches it) with EL1-only access:
//!
//!   * the vector table: every entry is `hvc #N` (N: which vector), so an
//!     exception from EL0 (SVC, an abort, an undefined or trapped
//!     instruction, WFI) exits to kwnode with ESR_EL1, FAR_EL1, ELR_EL1 and
//!     SPSR_EL1 as the architecture left them;
//!   * the entries kwnode enters through (`Enter`), each ending in CLREX
//!     and ERET to ELR_EL1/SPSR_EL1 (the user pc and PSTATE): plain, after
//!     TLBI VMALLE1 (the tables changed), or after TLBI VALE1 of the one page
//!     in TPIDR_EL1 (a page made writable), x0 kept on the EL1 stack.
//!
//! A quantum ends with the virtual timer (an exit when it fires; the
//! framework masks it then, `run` unmasks it before it arms it again), an
//! INTERRUPT with `kick` (hv_vcpus_exit from the session's thread).
//!
//! Threads: a vCPU belongs to the thread that created it. `Cpu.create`,
//! `run`, the register accessors and `destroy` run on the core's runner
//! thread only; `kick` on any thread (it reads `vcpu` once `live` is set).

const std = @import("std");
const builtin = @import("builtin");

/// Whether this kwnode can have the executor (it still needs the
/// com.apple.security.hypervisor entitlement at run time: `setup` says).
pub const available = builtin.os.tag == .macos and builtin.cpu.arch == .aarch64;

// ---- Hypervisor.framework (hv_vm.h, hv_vcpu.h, hv_vcpu_types.h) ----

const hv_return_t = i32;
const HV_SUCCESS: hv_return_t = 0;
const HV_MEMORY_READ: u64 = 1 << 0;
const HV_MEMORY_WRITE: u64 = 1 << 1;
const HV_MEMORY_EXEC: u64 = 1 << 2;

pub const ExitReason = enum(u32) { canceled = 0, exception = 1, vtimer = 2, unknown = 3, _ };
const VcpuExit = extern struct {
    reason: ExitReason,
    syndrome: u64,
    virtual_address: u64,
    physical_address: u64,
};

pub const reg_pc: u32 = 31;
const reg_fpcr: u32 = 32;
const reg_fpsr: u32 = 33;
pub const reg_cpsr: u32 = 34;

const sys_sctlr_el1: u16 = 0xc080;
const sys_cpacr_el1: u16 = 0xc082;
const sys_ttbr0_el1: u16 = 0xc100;
const sys_ttbr1_el1: u16 = 0xc101;
const sys_tcr_el1: u16 = 0xc102;
const sys_spsr_el1: u16 = 0xc200;
const sys_elr_el1: u16 = 0xc201;
const sys_sp_el0: u16 = 0xc208;
const sys_esr_el1: u16 = 0xc290;
const sys_far_el1: u16 = 0xc300;
const sys_mair_el1: u16 = 0xc510;
const sys_vbar_el1: u16 = 0xc600;
const sys_tpidr_el1: u16 = 0xc684;
const sys_cntkctl_el1: u16 = 0xc708;
const sys_tpidr_el0: u16 = 0xde82;
const sys_tpidrro_el0: u16 = 0xde83;
const sys_cntv_ctl_el0: u16 = 0xdf19;
const sys_cntv_cval_el0: u16 = 0xdf1a;
const sys_sp_el1: u16 = 0xe208;

const hv = if (available) struct {
    extern "c" fn hv_vm_config_create() ?*anyopaque;
    extern "c" fn hv_vm_config_get_max_ipa_size(bits: *u32) hv_return_t;
    extern "c" fn hv_vm_config_set_ipa_size(config: ?*anyopaque, bits: u32) hv_return_t;
    extern "c" fn hv_vm_create(config: ?*anyopaque) hv_return_t;
    extern "c" fn hv_vm_map(addr: *anyopaque, ipa: u64, size: usize, flags: u64) hv_return_t;
    extern "c" fn hv_vm_unmap(ipa: u64, size: usize) hv_return_t;
    extern "c" fn hv_vcpu_create(vcpu: *u64, exit: **VcpuExit, config: ?*anyopaque) hv_return_t;
    extern "c" fn hv_vcpu_destroy(vcpu: u64) hv_return_t;
    extern "c" fn hv_vcpu_run(vcpu: u64) hv_return_t;
    extern "c" fn hv_vcpus_exit(vcpus: [*]const u64, count: u32) hv_return_t;
    extern "c" fn hv_vcpu_get_reg(vcpu: u64, reg: u32, value: *u64) hv_return_t;
    extern "c" fn hv_vcpu_set_reg(vcpu: u64, reg: u32, value: u64) hv_return_t;
    extern "c" fn hv_vcpu_get_simd_fp_reg(vcpu: u64, reg: u32, value: *@Vector(16, u8)) hv_return_t;
    extern "c" fn hv_vcpu_set_simd_fp_reg(vcpu: u64, reg: u32, value: @Vector(16, u8)) hv_return_t;
    extern "c" fn hv_vcpu_get_sys_reg(vcpu: u64, reg: u16, value: *u64) hv_return_t;
    extern "c" fn hv_vcpu_set_sys_reg(vcpu: u64, reg: u16, value: u64) hv_return_t;
    extern "c" fn hv_vcpu_set_vtimer_mask(vcpu: u64, masked: bool) hv_return_t;
    extern "c" fn hv_vcpu_get_vtimer_offset(vcpu: u64, offset: *u64) hv_return_t;
    extern "c" fn mach_absolute_time() u64;
    extern "c" fn sys_icache_invalidate(start: *anyopaque, len: usize) void;
} else struct {};

fn check(rc: hv_return_t) !void {
    if (rc != HV_SUCCESS) return error.Hypervisor;
}

// ---- the VM and its IPA space ----

/// The process's VM (created by `setup`) and the IPA ranges cores hold.
const Vm = struct {
    mutex: std.Io.Mutex = .init,
    ready: bool = false,
    ipa_bits: u32 = 36,
    /// The next IPA never handed out; freed ranges are reused by size.
    next: u64 = ipa_first,
    free: [64]Range = undefined,
    n_free: usize = 0,
};
const Range = struct { ipa: u64, len: u64 };
var vm: Vm = .{};
/// IPAs below this stay unused (a null page table address is never valid).
const ipa_first: u64 = 1 << 32;

/// Creates the VM, with the largest IPA space the machine offers. Fails
/// without the hypervisor entitlement (error.Hypervisor) or on another OS.
pub fn setup(io: std.Io) !void {
    if (!available) return error.Unsupported;
    vm.mutex.lockUncancelable(io);
    defer vm.mutex.unlock(io);
    if (vm.ready) return;
    var bits: u32 = 36;
    _ = hv.hv_vm_config_get_max_ipa_size(&bits);
    const config = hv.hv_vm_config_create();
    if (config != null) _ = hv.hv_vm_config_set_ipa_size(config, bits);
    try check(hv.hv_vm_create(config));
    vm.ipa_bits = bits;
    vm.ready = true;
}

/// The physical address range the architecture's TCR_EL1.IPS names.
fn ipsField(bits: u32) u64 {
    return if (bits <= 32) 0 else if (bits <= 36) 1 else if (bits <= 40) 2 else if (bits <= 42) 3 else if (bits <= 44) 4 else 5;
}

/// Maps a core's frames (16 KiB aligned, a multiple of 16 KiB) into the VM;
/// returns their IPA, the core's physical address of mem[0].
pub fn mapFrames(io: std.Io, mem: []u8) !u64 {
    if (!available) return error.Unsupported;
    vm.mutex.lockUncancelable(io);
    defer vm.mutex.unlock(io);
    const len: u64 = mem.len;
    const ipa = for (vm.free[0..vm.n_free], 0..) |r, i| {
        if (r.len == len) {
            vm.free[i] = vm.free[vm.n_free - 1];
            vm.n_free -= 1;
            break r.ipa;
        }
    } else blk: {
        const at = std.mem.alignForward(u64, vm.next, 1 << 21);
        if (at + len > (@as(u64, 1) << @intCast(vm.ipa_bits))) return error.OutOfAddressSpace;
        vm.next = at + len;
        break :blk at;
    };
    try check(hv.hv_vm_map(mem.ptr, ipa, mem.len, HV_MEMORY_READ | HV_MEMORY_WRITE | HV_MEMORY_EXEC));
    return ipa;
}

pub fn unmapFrames(io: std.Io, ipa: u64, len: u64) void {
    if (!available) return;
    vm.mutex.lockUncancelable(io);
    defer vm.mutex.unlock(io);
    _ = hv.hv_vm_unmap(ipa, len);
    if (vm.n_free < vm.free.len) {
        vm.free[vm.n_free] = .{ .ipa = ipa, .len = len };
        vm.n_free += 1;
    }
}

/// After kwnode wrote a page the vCPU may execute: its data writes leave
/// the instruction cache as it was (the frame may have held other code).
pub fn icacheInvalidate(bytes: *[4096]u8) void {
    if (available) hv.sys_icache_invalidate(bytes, bytes.len);
}

// ---- descriptors (VMSAv8-64, 4 KiB granule) ----

pub const desc = struct {
    pub const valid: u64 = 1 << 0;
    /// Bit 1: a table (levels 0..2) or a page (level 3).
    pub const table: u64 = 0b11;
    pub const page: u64 = 0b11;
    /// AttrIndx 0 (MAIR attr0: normal write-back), inner shareable, AF.
    pub const normal: u64 = (0b11 << 8) | (1 << 10);
    /// AP[2:1]: 00 EL1 only, 01 read-write at EL0 and EL1, 11 read-only at both.
    pub const ap_mask: u64 = 0b11 << 6;
    pub const ap_el1: u64 = 0b00 << 6;
    pub const ap_rw: u64 = 0b01 << 6;
    pub const ap_ro: u64 = 0b11 << 6;
    pub const pxn: u64 = 1 << 53;
    pub const uxn: u64 = 1 << 54;
    /// Software bits (ignored by the walk): the page may be written (it is
    /// mapped read-only until written: the first write faults, and the core
    /// marks it), and it was written since the last write-back.
    pub const sw_write: u64 = 1 << 55;
    pub const sw_dirty: u64 = 1 << 56;
    pub const addr_mask: u64 = 0x0000_ffff_ffff_f000;
};

// ---- the EL1 stub ----

/// Where the stub page and the EL1 stack are, through TTBR1.
pub const stub_va: u64 = 0xffff_ffff_ffff_e000;
const stack_va: u64 = 0xffff_ffff_ffff_d000;

/// Entry points in the stub page (offsets from stub_va).
pub const Enter = enum(u64) { plain = 0x800, flush_all = 0x840, flush_page = 0x880 };

/// The vector the stub's `hvc` names: the low 16 bits of an HVC exit's ESR.
pub const Vector = enum(u16) { sync = 1, irq = 2, fiq = 3, serror = 4, _ };

/// The stub page's bytes.
fn stubPage(out: *[4096]u8) void {
    @memset(out, 0);
    const hvc = struct {
        fn f(imm: u16) u32 {
            return 0xd400_0002 | (@as(u32, imm) << 5);
        }
    }.f;
    // 16 vectors of 0x80 bytes: current EL with SP0 (0x10..), with SPx
    // (0x14..), lower EL AArch64 (1..4), lower EL AArch32 (0x20..).
    for (0..16) |i| {
        const imm: u16 = switch (i) {
            0...3 => @intCast(0x10 + i),
            4...7 => @intCast(0x14 + i - 4),
            8...11 => @intCast(1 + i - 8),
            else => @intCast(0x20 + i - 12),
        };
        std.mem.writeInt(u32, out[i * 0x80 ..][0..4], hvc(imm), .little);
    }
    const clrex: u32 = 0xd503_305f;
    const eret: u32 = 0xd69f_03e0;
    const dsb_nsh: u32 = 0xd503_379f;
    const isb: u32 = 0xd503_3fdf;
    const put = struct {
        fn f(o: *[4096]u8, at: u64, words: []const u32) void {
            for (words, 0..) |w, k| std.mem.writeInt(u32, o[at + 4 * k ..][0..4], w, .little);
        }
    }.f;
    put(out, @intFromEnum(Enter.plain), &.{ clrex, eret });
    // tlbi vmalle1
    put(out, @intFromEnum(Enter.flush_all), &.{ 0xd508_871f, dsb_nsh, isb, clrex, eret });
    // str x0, [sp, #-16]!; mrs x0, tpidr_el1; tlbi vale1, x0; dsb nsh; isb; ldr x0, [sp], #16
    put(out, @intFromEnum(Enter.flush_page), &.{ 0xf81f_0fe0, 0xd538_d080, 0xd508_87a0, dsb_nsh, isb, 0xf841_07e0, clrex, eret });
}

/// What the core gives the vCPU at creation: its frames' allocator for the
/// stub's pages and TTBR1 tables, and where those frames are.
pub const Frames = struct {
    ctx: *anyopaque,
    /// A zeroed frame's physical address (an IPA).
    alloc: *const fn (ctx: *anyopaque) anyerror!u64,
    bytes: *const fn (ctx: *anyopaque, pa: u64) *[4096]u8,
};

/// A raw exit, decoded only as far as the architecture goes.
pub const Exit = struct {
    reason: ExitReason,
    /// For `.exception` from EL0: ESR_EL1, FAR_EL1, ELR_EL1, SPSR_EL1.
    esr: u64 = 0,
    far: u64 = 0,
    elr: u64 = 0,
    spsr: u64 = 0,
    /// The stub's vector (`.exception` only); not `.sync` etc.: a stub bug.
    vector: u16 = 0,
};

pub const Cpu = struct {
    vcpu: u64 = 0,
    exit: *VcpuExit = undefined,
    /// Set once `vcpu` is valid (kick reads it then).
    live: std.atomic.Value(bool) = .init(false),
    ttbr1: u64 = 0,
    /// The guest counter's frequency and its offset from the host's.
    cntfrq: u64 = 0,
    vtoff: u64 = 0,

    /// On the runner's thread: the vCPU, its EL1 state and the stub.
    pub fn create(c: *Cpu, f: Frames) !void {
        if (comptime !available) return error.Unsupported;
        // TTBR1: four levels down to the stub's and the stack's pages.
        const root = try f.alloc(f.ctx);
        var t = root;
        var level: u6 = 3;
        while (level > 0) : (level -= 1) {
            const next = try f.alloc(f.ctx);
            const e = &tablePtr(f, t)[@intCast((stub_va >> (12 + 9 * level)) & 511)];
            e.* = next | desc.table;
            t = next;
        }
        const stub = try f.alloc(f.ctx);
        stubPage(f.bytes(f.ctx, stub));
        const stack = try f.alloc(f.ctx);
        // The stub's and the stack's pages share the last table (one 2 MiB block).
        tablePtr(f, t)[@intCast((stub_va >> 12) & 511)] = stub | desc.page | desc.normal | desc.ap_el1 | desc.uxn;
        tablePtr(f, t)[@intCast((stack_va >> 12) & 511)] = stack | desc.page | desc.normal | desc.ap_el1 | desc.uxn | desc.pxn;
        c.ttbr1 = root;

        try check(hv.hv_vcpu_create(&c.vcpu, &c.exit, null));
        errdefer _ = hv.hv_vcpu_destroy(c.vcpu);
        const sctlr: u64 = (1 << 0) | // M: the MMU
            (1 << 2) | (1 << 12) | // C, I: caches
            (1 << 14) | // DZE: DC ZVA at EL0
            (1 << 15) | // UCT: CTR_EL0 at EL0
            (1 << 26) | // UCI: cache maintenance at EL0
            // nTWI, nTWE clear: WFI and WFE trap (kwemu runs them as NOPs);
            // A, SA0 clear: unaligned data and SP allowed; EnIA.. clear: the
            // PAC hints are NOPs; BT0 clear: no BTI.
            (1 << 11) | (1 << 20) | (1 << 22) | (1 << 23) | (1 << 28) | (1 << 29); // RES1
        const tcr: u64 = 16 | // T0SZ: 48-bit user addresses
            (0b01 << 8) | (0b01 << 10) | (0b11 << 12) | // IRGN0, ORGN0 write-back, SH0 inner; TG0 4 KiB
            (16 << 16) | (0b01 << 24) | (0b01 << 26) | (0b11 << 28) | (0b10 << 30) | // T1SZ, the same, TG1 4 KiB
            (ipsField(vm.ipa_bits) << 32) |
            (1 << 37); // TBI0: Linux's tagged user addresses
        const regs = [_]struct { u16, u64 }{
            .{ sys_sctlr_el1, sctlr },
            .{ sys_tcr_el1, tcr },
            .{ sys_mair_el1, 0xff }, // attr0: normal, write-back
            .{ sys_ttbr1_el1, root },
            .{ sys_vbar_el1, stub_va },
            .{ sys_sp_el1, stack_va + 4096 },
            .{ sys_cpacr_el1, 0b11 << 20 }, // FPEN: FP and AdvSIMD at EL0; SVE and SME trap
            .{ sys_cntkctl_el1, 0 }, // CNTVCT and CNTFRQ trap (kwemu's view)
            .{ sys_tpidrro_el0, 0 },
            .{ sys_cntv_ctl_el0, 0 },
        };
        for (regs) |r| try check(hv.hv_vcpu_set_sys_reg(c.vcpu, r[0], r[1]));
        _ = hv.hv_vcpu_get_vtimer_offset(c.vcpu, &c.vtoff);
        c.cntfrq = asm volatile ("mrs %[r], cntfrq_el0"
            : [r] "=r" (-> u64),
        );
        c.live.store(true, .release);
    }

    fn tablePtr(f: Frames, pa: u64) *[512]u64 {
        return @ptrCast(@alignCast(f.bytes(f.ctx, pa)));
    }

    /// On the runner's thread, after its last run.
    pub fn destroy(c: *Cpu) void {
        if (!available) return;
        if (!c.live.load(.acquire)) return;
        c.live.store(false, .release);
        _ = hv.hv_vcpu_destroy(c.vcpu);
    }

    /// Any thread: makes a run in progress (or the next one) exit.
    pub fn kick(c: *Cpu) void {
        if (!available) return;
        if (!c.live.load(.acquire)) return;
        const v = [1]u64{c.vcpu};
        _ = hv.hv_vcpus_exit(&v, 1);
    }

    /// The guest's virtual counter now.
    pub fn counter(c: *const Cpu) u64 {
        if (comptime !available) return 0;
        // The framework's offset is from mach_absolute_time (which runs at
        // the counter's frequency on Apple Silicon).
        return hv.mach_absolute_time() -% c.vtoff;
    }

    /// Arms the virtual timer `ns` from now (0: disarms it).
    pub fn arm(c: *Cpu, ns: u64) !void {
        if (comptime !available) return error.Unsupported;
        if (ns == 0) return check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_cntv_ctl_el0, 0));
        const ticks = @max(1, (@as(u128, ns) * c.cntfrq) / std.time.ns_per_s);
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_cntv_cval_el0, c.counter() +% @as(u64, @intCast(@min(ticks, std.math.maxInt(u63))))));
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_cntv_ctl_el0, 1));
        try check(hv.hv_vcpu_set_vtimer_mask(c.vcpu, false));
    }

    /// Runs user code at `pc` with PSTATE `pstate` (EL0t, NZCV) in space
    /// `ttbr0` until an exit; `enter` flushes on the way (`flush_page`:
    /// the page at `page_va`).
    pub fn run(c: *Cpu, ttbr0: u64, pc: u64, pstate: u64, enter: Enter, page_va: u64) !Exit {
        if (comptime !available) return error.Unsupported;
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_ttbr0_el1, ttbr0));
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_elr_el1, pc));
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_spsr_el1, pstate));
        if (enter == .flush_page) try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_tpidr_el1, (page_va >> 12) & ((1 << 44) - 1)));
        try check(hv.hv_vcpu_set_reg(c.vcpu, reg_pc, stub_va + @intFromEnum(enter)));
        try check(hv.hv_vcpu_set_reg(c.vcpu, reg_cpsr, 0x3c5)); // EL1h, DAIF masked
        return c.resumeRun();
    }

    /// Runs the vCPU on from where it is (an exit inside the stub).
    pub fn resumeRun(c: *Cpu) !Exit {
        if (comptime !available) return error.Unsupported;
        try check(hv.hv_vcpu_run(c.vcpu));
        var x: Exit = .{ .reason = c.exit.reason };
        if (x.reason != .exception) return x;
        x.vector = @truncate(c.exit.syndrome);
        if (c.exit.syndrome >> 26 & 0x3f != 0x16) {
            // Not the stub's HVC: an exception to EL2 (a stage-2 fault: kwnode's bug).
            x.vector = 0xffff;
            x.esr = c.exit.syndrome;
            x.far = c.exit.virtual_address;
            return x;
        }
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_esr_el1, &x.esr));
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_far_el1, &x.far));
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_elr_el1, &x.elr));
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_spsr_el1, &x.spsr));
        return x;
    }

    pub fn getX(c: *Cpu, i: u32) !u64 {
        if (comptime !available) return error.Unsupported;
        var v: u64 = 0;
        try check(hv.hv_vcpu_get_reg(c.vcpu, i, &v));
        return v;
    }

    pub fn setX(c: *Cpu, i: u32, v: u64) !void {
        if (comptime !available) return error.Unsupported;
        try check(hv.hv_vcpu_set_reg(c.vcpu, i, v));
    }

    /// Loads a task's registers (kw_regs) into the vCPU, but pc and NZCV
    /// (they go to `run`).
    pub fn load(c: *Cpu, r: anytype) !void {
        if (comptime !available) return error.Unsupported;
        for (r.x, 0..) |v, i| try check(hv.hv_vcpu_set_reg(c.vcpu, @intCast(i), v));
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_sp_el0, r.sp));
        try check(hv.hv_vcpu_set_reg(c.vcpu, reg_fpcr, r.fpcr));
        try check(hv.hv_vcpu_set_reg(c.vcpu, reg_fpsr, r.fpsr));
        try check(hv.hv_vcpu_set_sys_reg(c.vcpu, sys_tpidr_el0, r.tpidr_el0));
        for (0..32) |i| {
            const q: @Vector(16, u8) = @bitCast(r.v[i]);
            try check(hv.hv_vcpu_set_simd_fp_reg(c.vcpu, @intCast(i), q));
        }
    }

    /// Stores the vCPU's registers into a task's (kw_regs), but pc and NZCV.
    pub fn save(c: *Cpu, r: anytype) !void {
        if (comptime !available) return error.Unsupported;
        for (&r.x, 0..) |*v, i| try check(hv.hv_vcpu_get_reg(c.vcpu, @intCast(i), v));
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_sp_el0, &r.sp));
        var w: u64 = 0;
        try check(hv.hv_vcpu_get_reg(c.vcpu, reg_fpcr, &w));
        r.fpcr = @truncate(w);
        try check(hv.hv_vcpu_get_reg(c.vcpu, reg_fpsr, &w));
        r.fpsr = @truncate(w);
        try check(hv.hv_vcpu_get_sys_reg(c.vcpu, sys_tpidr_el0, &r.tpidr_el0));
        for (0..32) |i| {
            var q: @Vector(16, u8) = undefined;
            try check(hv.hv_vcpu_get_simd_fp_reg(c.vcpu, @intCast(i), &q));
            r.v[i] = @bitCast(q);
        }
    }
};

// ---- ESR_EL1 (the exits exec.zig decodes) ----

pub const ec = struct {
    pub const unknown: u6 = 0x00;
    pub const wfx: u6 = 0x01;
    pub const illegal_state: u6 = 0x0e;
    pub const svc64: u6 = 0x15;
    pub const sysreg: u6 = 0x18;
    pub const iabt_lower: u6 = 0x20;
    pub const pc_align: u6 = 0x22;
    pub const dabt_lower: u6 = 0x24;
    pub const sp_align: u6 = 0x26;
    pub const brk64: u6 = 0x3c;
};

pub fn esrClass(esr: u64) u6 {
    return @truncate(esr >> 26);
}
