// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode: rents this machine's cores, memory and GPU to an unkernel guest.
//!
//!   kwnode [--config kwnode.toml] [--check]
//!
//! One port serves raw TCP (the magic "KWN1", then length-prefixed frames)
//! and WebSocket (one binary message per frame). node/README.md, PROTOCOL.md.
//!
//! This file: the command line, the config checked against the machine,
//! the executors' and the sandbox's setup, then the listener: a thread per
//! connection (session.zig) and the hello watchdog's.

const std = @import("std");
const builtin = @import("builtin");
const config = @import("config.zig");
const exec = @import("exec.zig");
const lease = @import("lease.zig");
const machine = @import("machine.zig");
const sandbox = @import("sandbox.zig");
const zygote = @import("zygote.zig");
const docker = @import("docker.zig");
const session = @import("session.zig");
const transport = @import("transport.zig");
const log = @import("log.zig").log;

pub fn main(init: std.process.Init) !u8 {
    const io = init.io;
    const started = std.Io.Clock.awake.now(io);
    const gpa = init.gpa;
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);
    // In the EXEC sandbox, started by kwnode itself (sandbox.zig).
    if (args.len >= 2 and std.mem.eql(u8, args[1], zygote.flag)) return zygote.main(args[2..]);
    var path: []const u8 = "kwnode.toml";
    var check_only = false;
    var i: usize = 1;
    while (i < args.len) : (i += 1) {
        const a = args[i];
        if (std.mem.eql(u8, a, "--config") and i + 1 < args.len) {
            i += 1;
            path = args[i];
        } else if (std.mem.eql(u8, a, "--check")) {
            check_only = true;
        } else {
            std.Io.File.stderr().writeStreamingAll(io, "usage: kwnode [--config kwnode.toml] [--check]\n") catch {};
            return 2;
        }
    }
    const text = std.Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(1 << 20)) catch |e| {
        log("cannot read {s}: {s}", .{ path, @errorName(e) });
        return 2;
    };
    var diag: config.Diag = .{};
    const cfg = try arena.create(config.Config);
    cfg.* = config.parse(arena, text, &diag) catch |e| {
        log("{s}:{d}: {s} ({s})", .{ path, diag.line, diag.msg, @errorName(e) });
        return 2;
    };

    // A descriptor per connection, relay and program, and three per program's
    // pipes: the default soft limit (1024) ran out at a few hundred programs.
    sandbox.raiseNofile();

    // Refuse what this machine cannot give.
    const m = machine.probe(io, gpa);
    if (cfg.cores > m.cpus) {
        log("cores = {d}, but this machine has {d}", .{ cfg.cores, m.cpus });
        return 2;
    }
    if (m.mem_total != 0 and cfg.ram > m.mem_total) {
        log("ram = {d} MiB, but this machine has {d} MiB", .{ cfg.ram >> 20, m.mem_total >> 20 });
        return 2;
    }
    if (m.mem_available != 0 and cfg.ram > m.mem_available)
        log("warning: ram = {d} MiB is more than the {d} MiB available now", .{ cfg.ram >> 20, m.mem_available >> 20 });
    if (cfg.token.len == 0) {
        log("token is empty: every client would be refused", .{});
        return 2;
    }
    const hp = config.splitHostPort(cfg.listen) orelse {
        log("listen = \"{s}\": expected HOST:PORT", .{cfg.listen});
        return 2;
    };
    if (cfg.executor == .wasmtime and !exec.wasmtime_available) {
        log("executor = \"wasmtime\", but this kwnode was built without -Dwasmtime", .{});
        return 2;
    }
    const executor = if (cfg.executor == .wasmtime) "kwemu JIT on Wasmtime" else "native kwemu";
    log("{s}: {d} cores, {d} MiB, gpu {s}, executor {s} ({s}), exec {s}, {d} services", .{
        cfg.name, cfg.cores, cfg.ram >> 20, if (cfg.gpu) "on" else "off", executor, @tagName(builtin.cpu.arch), if (cfg.exec) "on" else "off", cfg.services.len,
    });
    if (check_only) return 0;
    if (cfg.exec) sandbox.setup(io, arena, cfg.gpu) catch |e| {
        log("exec = true needs root, {s}, the user {s} and the directory {s}: {s}", .{ sandbox.bwrap, sandbox.user, sandbox.tree, @errorName(e) });
        return 2;
    };
    exec.setup(cfg.executor, cfg.ram, init.environ_map) catch |e| {
        log("executor: {s}", .{@errorName(e)});
        return 2;
    };

    const node = try arena.create(session.Node);
    node.* = .{ .io = io, .gpa = gpa, .cfg = cfg, .table = .{ .io = io, .cores = cfg.cores, .ram = cfg.ram }, .started = started };
    // Attached containers of guests of an earlier run: no lease of theirs is live.
    docker.reap(cfg.services, null);
    if (init.environ_map.get("KWNODE_NET")) |s| {
        node.net = transport.NetSim.parse(s);
        if (node.net.active()) log("simulating KWNODE_NET={s}", .{s});
    }
    const addr = try std.Io.net.IpAddress.parse(hp.host, hp.port);
    var server = try addr.listen(io, .{ .reuse_address = true });
    defer server.deinit(io);
    log("listening on {s}:{d}", .{ hp.host, hp.port });
    log("url: ws://{s}:{d}/#token={s}  (raw: {s}:{d})", .{ hp.host, hp.port, cfg.token, hp.host, hp.port });
    (try std.Thread.spawn(.{}, session.Node.watchHellos, .{node})).detach();

    while (true) {
        const stream = server.accept(io) catch |e| {
            // Out of descriptors, say: retry, not spin.
            log("accept: {s}", .{@errorName(e)});
            std.Io.sleep(io, .fromMilliseconds(100), .awake) catch {};
            continue;
        };
        const t = std.Thread.spawn(.{}, session.serve, .{ node, stream }) catch |e| {
            log("thread: {s}", .{@errorName(e)});
            stream.close(io);
            continue;
        };
        t.detach();
    }
}

test {
    _ = config;
    _ = exec;
    _ = lease;
    _ = machine;
    _ = sandbox;
    _ = session;
    _ = transport;
    _ = @import("proto.zig");
    _ = @import("swap.zig");
    _ = @import("proc.zig");
    _ = @import("relay.zig");
    _ = zygote;
    _ = docker;
    _ = @import("runner.zig");
    _ = @import("stats.zig");
}
