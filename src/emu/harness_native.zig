// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! Native front end of the kwemu test harness (links the native libkwemu.a).
//! usage: kwemu-harness [--stats] [--verbose] [--slice N] [--mem MiB] [--ref] [--lockstep SEED]
//!        [--remote HOST:PORT [--token T] [--prefetch N]] guest.elf [args...]
//! --remote runs the guest's user code on a kwnode (harness_remote.zig);
//! the token defaults to $KWNODE_TOKEN, KWNODE_NET simulates the network.

const std = @import("std");
const kw = @import("kw_h");
const harness = @import("harness.zig");
const harness_remote = @import("harness_remote.zig");
const proto = @import("kwnode_proto");

var io: std.Io = undefined;

fn hostWrite(fd: i32, bytes: []const u8) void {
    const f = if (fd == 2) std.Io.File.stderr() else std.Io.File.stdout();
    f.writeStreamingAll(io, bytes) catch {};
}

fn discard(fd: i32, bytes: []const u8) void {
    _ = fd;
    _ = bytes;
}

fn nowNs() u64 {
    return @intCast(@max(0, std.Io.Clock.awake.now(io).toNanoseconds()));
}

var cpu_block: [kw.KW_CPU_SIZE]u8 align(8) = undefined;

pub fn main(init: std.process.Init) !u8 {
    io = init.io;
    const gpa = init.gpa;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    var opt: harness.Options = .{};
    var mem_mib: usize = 512;
    var lock_seed: ?u64 = null;
    var remote_addr: ?[]const u8 = null;
    var token: []const u8 = init.environ_map.get("KWNODE_TOKEN") orelse "";
    var prefetch: u32 = 16;
    var i: usize = 1;
    while (i < args.len and std.mem.startsWith(u8, args[i], "--")) : (i += 1) {
        if (std.mem.eql(u8, args[i], "--stats")) opt.stats = true;
        if (std.mem.eql(u8, args[i], "--verbose")) opt.verbose = true;
        if (std.mem.eql(u8, args[i], "--ref")) opt.ref = true;
        if (std.mem.eql(u8, args[i], "--lockstep") and i + 1 < args.len) {
            i += 1;
            lock_seed = try std.fmt.parseInt(u64, args[i], 0);
        }
        if (std.mem.eql(u8, args[i], "--slice") and i + 1 < args.len) {
            i += 1;
            opt.slice = try std.fmt.parseInt(u64, args[i], 10);
        }
        if (std.mem.eql(u8, args[i], "--mem") and i + 1 < args.len) {
            i += 1;
            mem_mib = try std.fmt.parseInt(usize, args[i], 10);
        }
        if (std.mem.eql(u8, args[i], "--remote") and i + 1 < args.len) {
            i += 1;
            remote_addr = args[i];
        }
        if (std.mem.eql(u8, args[i], "--token") and i + 1 < args.len) {
            i += 1;
            token = args[i];
        }
        if (std.mem.eql(u8, args[i], "--prefetch") and i + 1 < args.len) {
            i += 1;
            prefetch = try std.fmt.parseInt(u32, args[i], 10);
        }
    }
    if (i >= args.len) {
        hostWrite(2, "usage: kwemu-harness [--stats] [--verbose] [--slice N] [--mem MiB] [--ref] [--lockstep SEED] [--remote HOST:PORT [--token T] [--prefetch N]] guest.elf [args...]\n");
        return 2;
    }
    const image = try std.Io.Dir.cwd().readFileAlloc(io, args[i], gpa, .limited(256 << 20));
    defer gpa.free(image);

    // Zeroed "physical memory" (lazily committed by the host OS).
    const mem = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(4096), mem_mib << 20);
    defer std.heap.page_allocator.free(mem);

    var m = harness.Machine.init(.{ .write = hostWrite, .now_ns = nowNs }, opt, mem, &cpu_block);
    const env: []const []const u8 = &.{ "HOME=/", "PATH=/bin", "TERM=dumb" };
    m.load(image, args[i..], env) catch |e| {
        hostWrite(2, @errorName(e));
        hostWrite(2, ": cannot load guest\n");
        return 2;
    };
    if (remote_addr) |ra| {
        const rbuf = try gpa.alloc(u8, proto.max_frame + 64);
        defer gpa.free(rbuf);
        var wbuf: [64 << 10]u8 = undefined;
        var client: harness_remote.Client = undefined;
        client.connect(gpa, io, ra, token, @as(u64, mem_mib) << 20, rbuf, &wbuf) catch |e| {
            hostWrite(2, "kwemu-harness: cannot use kwnode at ");
            hostWrite(2, ra);
            hostWrite(2, ": ");
            hostWrite(2, @errorName(e));
            hostWrite(2, "\n");
            return 2;
        };
        if (init.environ_map.get("KWNODE_NET")) |s| client.conn.net = proto.NetSim.parse(s);
        client.prefetch = prefetch;
        m.remote = client.remote();
        const code = m.run();
        if (opt.stats) client.printStats(&m);
        return code;
    }
    const seed = lock_seed orelse return m.run();
    // Lockstep: a second machine (the reference) on its own memory.
    const mem2 = try std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(4096), mem_mib << 20);
    defer std.heap.page_allocator.free(mem2);
    const cpu2 = try gpa.alignedAlloc(u8, .fromByteUnits(8), kw.KW_CPU_SIZE);
    defer gpa.free(cpu2);
    var r = harness.Machine.init(.{ .write = discard, .now_ns = nowNs }, opt, mem2, cpu2[0..kw.KW_CPU_SIZE]);
    try r.load(image, args[i..], env);
    return harness.lockstep(&m, &r, seed);
}
