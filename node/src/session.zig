// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! One client connection (node/PROTOCOL.md): its handshake, then its
//! frames dispatched until it ends, then its teardown.
//!
//! Threads: the connection's own thread (`serve`) reads every frame and
//! runs everything but RUNs, streams and the hello watchdog. Each core the
//! connection runs has a runner thread (runner.zig), each stream a thread of
//! its own (relay.zig, proc.zig); they all send on the connection
//! (transport.zig orders sends) and count in its traffic.
//!
//! Locks, in order: lease.Table.mutex, then Lease.store_mutex; a session's
//! `streams_mutex`, then a Proc's or Relay's own mutex; a connection's send
//! mutex last (any thread, under none of the others but those two).
//!
//! Teardown: leave the lease first (a reloaded page finds the cores free),
//! shut the socket down (a sender blocked on a dead peer returns), hang up
//! every stream and wait until each thread removed it, stop the cores'
//! RUNs and their threads, then unlink from the table. Nothing that outlives
//! the session points at it.

const std = @import("std");
const machine = @import("machine.zig");
/// The errno in a VDONE: Linux's (the wire's) on every platform.
const linux = std.os.linux;
const os = @import("os.zig");
const builtin = @import("builtin");
const config = @import("config.zig");
const proto = @import("proto.zig");
const transport = @import("transport.zig");
const docker = @import("docker.zig");
const exec = @import("exec.zig");
const lease = @import("lease.zig");
const stats = @import("stats.zig");
const proc = @import("proc.zig");
const relay = @import("relay.zig");
const volume = @import("volume.zig");
const Runner = @import("runner.zig").Runner;
const log = @import("log.zig").log;

/// A client that sends no hello within this is shut down.
pub const hello_timeout_ns = 10 * std.time.ns_per_s;
/// Streams open at once on one connection (each is a thread).
pub const max_streams = 1024;
/// Volumes a node may have (handles 0 to this).
pub const max_volumes = 64;

/// What every session shares.
pub const Node = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    cfg: *const config.Config,
    table: lease.Table,
    net: transport.NetSim = .{},
    started: std.Io.Timestamp,
    volumes: *volume.Store,

    /// Shuts down the connections whose hello is late, once a second (its
    /// own thread, for the node's life).
    pub fn watchHellos(node: *Node) void {
        while (true) {
            std.Io.sleep(node.io, .fromSeconds(1), .awake) catch {};
            node.table.expireHellos(std.Io.Clock.awake.now(node.io).toNanoseconds());
        }
    }
};

const Stream = union(enum) {
    relay: *relay.Relay,
    proc: *proc.Proc,
    watch: *Watch,

    fn feed(s: Stream, bytes: []const u8) void {
        switch (s) {
            inline else => |x| x.feed(bytes),
        }
    }
    /// The client's CLOSE: a relay's half-close, a process's hangup.
    fn closeWrite(s: Stream) void {
        switch (s) {
            .relay => |r| r.closeWrite(),
            .proc => |p| p.hangup(),
            .watch => |w| w.hangup(),
        }
    }
    fn hangup(s: Stream) void {
        switch (s) {
            inline else => |x| x.hangup(),
        }
    }
};

const Session = struct {
    node: *Node,
    gpa: std.mem.Allocator,
    io: std.Io,
    conn: transport.Conn,
    m: lease.Member,
    /// Of its lease: cores and memory (each core gets ram / cores).
    leased_cores: u16 = 0,
    leased_ram: u64 = 0,
    /// The channels (cores) it may RUN: [chan_lo, chan_hi).
    chan_lo: u16 = 0,
    chan_hi: u16 = 0,
    /// Each core's runner (started at its first RUN).
    runners: [lease.max_cores]?*Runner = @splat(null),
    /// RUNs on runner threads now.
    inflight: std.atomic.Value(u32) = .init(0),
    /// Open streams, by channel: added by this thread, removed by each
    /// stream's own at its end.
    streams: std.AutoHashMapUnmanaged(u16, Stream) = .empty,
    streams_mutex: std.Io.Mutex = .init,
    /// Frames this thread builds.
    out: proto.Builder,
    /// The keys of the block volumes this connection claimed, by handle (0: none).
    claims: [max_volumes]u64 = @splat(0),

    fn send(s: *Session, frame: []const u8) !void {
        // Counted first: the client may ask for STATS as soon as it has the
        // frame, before a runner's thread would be back from the send.
        s.m.traffic.count(stats.Traffic.out, frame);
        try s.conn.send(frame);
    }

    fn recv(s: *Session) ![]const u8 {
        const f = try s.conn.recv();
        s.m.traffic.count(stats.Traffic.in, f);
        return f;
    }

    fn sink(s: *Session) exec.Sink {
        return .{ .ctx = s, .send = sinkSend };
    }

    fn sinkSend(ctx: *anyopaque, frame: []const u8) anyerror!void {
        const s: *Session = @ptrCast(@alignCast(ctx));
        try s.send(frame);
    }

    /// An ERROR; the connection goes on.
    fn sendErr(s: *Session, code: proto.ErrCode, chan: u16, msg: []const u8) !void {
        try s.out.errorFrame(code, chan, msg);
        try s.send(s.out.list.items);
    }
};

/// A connection, on its own thread.
pub fn serve(node: *Node, stream: std.Io.net.Stream) void {
    const gpa = node.gpa;
    const io = node.io;
    const rbuf = gpa.alloc(u8, proto.max_frame + 64) catch return stream.close(io);
    defer gpa.free(rbuf);
    var wbuf: [64 << 10]u8 = undefined;
    const s = gpa.create(Session) catch return stream.close(io);
    defer gpa.destroy(s);
    s.* = .{ .node = node, .gpa = gpa, .io = io, .conn = undefined, .m = .{ .conn = &s.conn }, .out = .{ .gpa = gpa } };
    defer s.out.deinit();
    s.conn.init(io, stream, rbuf, &wbuf);
    defer s.conn.close();
    s.conn.net = node.net;
    transport.setKeepalive(stream.socket.handle);
    s.m.hello_by = std.Io.Clock.awake.now(io).toNanoseconds() + hello_timeout_ns;
    if (!node.table.add(&s.m)) {
        log("refused a connection: {d} are open", .{lease.max_connections});
        return;
    }
    run(s) catch |e| switch (e) {
        error.EndOfStream, error.ReadFailed, error.ConnectionClose => {},
        else => log("session: {s}", .{@errorName(e)}),
    };
    teardown(s);
}

fn teardown(s: *Session) void {
    if (s.node.table.leave(&s.m)) |left| if (left.ended) {
        log("lease {d} ended{s} ({d} cores, {d} MiB free)", .{ left.id, if (left.others != 0) ", its other connections closed" else "", left.free.cores, left.free.ram >> 20 });
        docker.reap(s.node.cfg.services, left.id);
    };
    s.conn.shutdown();
    s.streams_mutex.lockUncancelable(s.io);
    var it = s.streams.valueIterator();
    while (it.next()) |x| x.hangup();
    s.streams_mutex.unlock(s.io);
    // Relays leave at once; processes after their hangup (within 5 s).
    while (true) {
        s.streams_mutex.lockUncancelable(s.io);
        const n = s.streams.count();
        s.streams_mutex.unlock(s.io);
        if (n == 0) break;
        std.Io.sleep(s.io, .fromNanoseconds(std.time.ns_per_ms), .awake) catch {};
    }
    s.streams.deinit(s.gpa);
    for (s.m.cores) |c| if (c) |core| {
        @atomicStore(u32, core.irq, 1, .monotonic);
        core.kick();
    };
    while (s.inflight.load(.acquire) != 0) std.Io.sleep(s.io, .fromNanoseconds(std.time.ns_per_ms), .awake) catch {};
    // Its claims lapse after the grace, unless another connection holds them.
    for (s.claims, 0..) |key, h| if (key != 0) s.node.volumes.drop(&s.node.volumes.vols[h], key);
    for (s.runners) |r| if (r) |x| x.quit();
    for (&s.m.cores) |*c| if (c.*) |core| {
        @atomicStore(?*exec.Core, c, null, .release);
        core.deinit();
    };
    s.node.table.remove(&s.m);
}

fn run(s: *Session) !void {
    const cfg = s.node.cfg;
    const r = &s.conn.reader.interface;
    const first = try r.peek(4);
    if (std.mem.eql(u8, first, proto.raw_magic)) {
        r.toss(4);
    } else if (std.mem.eql(u8, first, "GET ")) {
        try upgrade(s, cfg.allow_origins);
    } else return error.UnknownProtocol;

    // HELLO -> OFFER
    const hello = try s.recv();
    const h = try proto.header(hello);
    if (h.t != .hello) return s.sendErr(.protocol, 0, "expected hello");
    var cur: proto.Cursor = .{ .buf = hello[4..] };
    const ver = try cur.int(u16);
    const token = try cur.str();
    const client = cur.str() catch "";
    if (ver != proto.version) return s.sendErr(.version, 0, "protocol version mismatch");
    if (!tokenOk(cfg.token, token)) return s.sendErr(.auth, 0, "bad token");
    s.node.table.helloDone(&s.m);
    log("client {s} connected", .{client});
    try sendOffer(s);

    while (true) {
        const f = try s.recv();
        const fh = try proto.header(f);
        const body = f[4..];
        switch (fh.t) {
            .ping => {
                try s.out.reset(.pong, fh.chan);
                try s.out.bytes(body);
                try s.send(s.out.list.items);
            },
            .stats => try sendStats(s),
            .lease => try onLease(s, body),
            .join => try onJoin(s, body),
            .blk_read, .blk_write, .blk_discard, .blk_readz, .blk_writez => if (s.m.lease) |l| {
                try l.blk(s.io, s.gpa, fh.t, body, &s.out);
                try s.send(s.out.list.items);
            } else try s.sendErr(.no_lease, 0, "lease first"),
            .volumes => try sendVolumes(s),
            .claim => try onClaim(s, body),
            .vread, .vwrite, .vflush, .vdiscard => try onVolumeIo(s, fh.t, body),
            .release => {
                var c: proto.Cursor = .{ .buf = body };
                const vh = try c.int(u16);
                if (vh < max_volumes and vh < s.node.volumes.vols.len and s.claims[vh] != 0) {
                    s.node.volumes.release(&s.node.volumes.vols[vh], s.claims[vh]);
                    s.claims[vh] = 0;
                }
            },
            .run => try onRun(s, fh.chan, body),
            .sync => try onSync(s, fh.chan),
            .interrupt => if (fh.chan < lease.max_cores) {
                if (s.m.cores[fh.chan]) |core| {
                    @atomicStore(u32, core.irq, 1, .monotonic);
                    core.kick();
                }
            },
            .open => if (s.m.lease != null) try openStream(s, fh.chan, body) else try s.sendErr(.no_lease, fh.chan, "lease first"),
            .data => {
                // Under the lock: a stream's thread frees it at its end.
                s.streams_mutex.lockUncancelable(s.io);
                defer s.streams_mutex.unlock(s.io);
                if (s.streams.get(fh.chan)) |x| x.feed(body);
            },
            .close => {
                s.streams_mutex.lockUncancelable(s.io);
                defer s.streams_mutex.unlock(s.io);
                if (s.streams.get(fh.chan)) |x| x.closeWrite();
            },
            else => try s.sendErr(.protocol, fh.chan, "unexpected message"),
        }
    }
}

fn sendOffer(s: *Session) !void {
    const cfg = s.node.cfg;
    // What no lease holds now: a guest leases at most that.
    const free = s.node.table.free();
    try s.out.reset(.offer, 0);
    try s.out.int(u16, proto.version);
    try s.out.int(u16, free.cores);
    var flags: u32 = switch (cfg.executor) {
        .wasmtime => proto.offer_exec_wasmtime,
        .hvf => proto.offer_exec_hvf,
        .native => proto.offer_exec_native,
    } | proto.offer_blk_zip;
    if (cfg.gpu) flags |= proto.offer_gpu_vk;
    if (cfg.gpu and cfg.gpu_gl.len != 0) flags |= proto.offer_gpu_gl;
    if (cfg.gpu and cfg.gpu_smi.len != 0) flags |= proto.offer_gpu_smi;
    if (cfg.gpu and cfg.gpu_frames.len != 0) flags |= proto.offer_gpu_frames;
    if (cfg.display.len != 0) flags |= proto.offer_display;
    if (cfg.services.len != 0) flags |= proto.offer_services;
    if (cfg.exec) flags |= proto.offer_exec;
    if (cfg.exec and cfg.gpu) flags |= proto.offer_exec_gpu;
    if (cfg.volumes.len != 0) flags |= proto.offer_volumes;
    try s.out.int(u32, flags);
    try s.out.int(u64, free.ram);
    try s.out.str(cfg.name);
    try s.out.str(@tagName(builtin.cpu.arch));
    try s.send(s.out.list.items);
}

fn onLease(s: *Session, body: []const u8) !void {
    var c: proto.Cursor = .{ .buf = body };
    const cores = try c.int(u16);
    const ram = try c.int(u64);
    if (s.m.lease != null) return s.sendErr(.protocol, 0, "already leased");
    var free: lease.Free = undefined;
    const g = s.node.table.grant(s.gpa, &s.m, cores, ram, &free) catch |e| return switch (e) {
        error.TooMuch => s.sendErr(.too_much, 0, "asked for more than this node offers"),
        error.TooManyLeases => s.sendErr(.busy, 0, "this node has too many guests"),
        error.Busy => {
            var msg: [160]u8 = undefined;
            return s.sendErr(.busy, 0, std.fmt.bufPrint(&msg, "other guests lease this node: {d} cores and {d} MiB are free", .{ free.cores, free.ram >> 20 }) catch "other guests lease this node");
        },
    };
    s.leased_cores = cores;
    s.leased_ram = g.ram;
    s.chan_hi = cores;
    log("lease {d}: {d} cores, {d} MiB ({d} MiB of it swap)", .{ g.id, cores, g.ram >> 20, g.swap >> 20 });
    try s.out.reset(.leased, 0);
    try s.out.int(u32, g.id);
    try s.out.int(u16, cores);
    try s.out.int(u64, g.ram);
    try s.out.int(u64, g.key);
    try s.out.int(u64, g.swap);
    try s.send(s.out.list.items);
}

fn onJoin(s: *Session, body: []const u8) !void {
    var c: proto.Cursor = .{ .buf = body };
    const id = try c.int(u32);
    const key = try c.int(u64);
    const core = try c.int(u16);
    if (s.m.lease != null) return s.sendErr(.protocol, 0, "already leased");
    const l = s.node.table.join(&s.m, id, key, core) catch return s.sendErr(.no_lease, 0, "no such lease or core");
    // A member's own thread reads its lease's size: fixed while it is in it.
    s.leased_cores = l.cores;
    s.leased_ram = l.ram;
    s.chan_lo = if (core == lease.no_core) 0 else core;
    s.chan_hi = if (core == lease.no_core) 0 else core + 1;
    try s.out.reset(.joined, 0);
    try s.out.int(u16, core);
    try s.send(s.out.list.items);
}

fn onRun(s: *Session, chan: u16, body: []const u8) !void {
    if (s.m.lease == null or chan < s.chan_lo or chan >= s.chan_hi)
        return s.sendErr(.no_lease, chan, "no leased core on this channel");
    if (s.runners[chan]) |r| {
        if (r.isBusy()) return s.sendErr(.protocol, chan, "a RUN is already running on this core");
        return r.dispatch(body);
    }
    // The core's first RUN: it is this connection's from now on.
    if (!s.node.table.claim(&s.m, chan)) return s.sendErr(.no_lease, chan, "another connection runs this core");
    const core = s.m.cores[chan] orelse blk: {
        const c = exec.Core.init(s.gpa, s.io, s.leased_ram / s.leased_cores, s.node.cfg.executor) catch
            return s.sendErr(.unavailable, chan, "cannot allocate the core");
        @atomicStore(?*exec.Core, &s.m.cores[chan], c, .release);
        break :blk c;
    };
    const r = Runner.start(s.gpa, s.io, core, chan, s.sink(), &s.inflight) catch |e|
        return s.sendErr(.unavailable, chan, @errorName(e));
    s.runners[chan] = r;
    try r.dispatch(body);
}

/// SYNC between runs (the client's CPU is in its kernel): on this thread.
fn onSync(s: *Session, chan: u16) !void {
    if (chan < lease.max_cores) if (s.runners[chan]) |r| if (!r.isBusy()) {
        try r.core.sync(&s.out, chan, s.sink());
        return s.send(s.out.list.items);
    };
    try s.out.reset(.synced, chan);
    try s.out.int(u32, 0);
    try s.send(s.out.list.items);
}

/// STATS_REPLY: `u32 length, JSON`.
fn sendStats(s: *Session) !void {
    var aw: std.Io.Writer.Allocating = .init(s.gpa);
    defer aw.deinit();
    const w = &aw.writer;
    try w.writeAll(&.{ @intFromEnum(proto.Type.stats_reply), 0, 0, 0, 0, 0, 0, 0 });
    const now: stats.Now = .{ .m = machine.probe(s.io, s.gpa), .ticks = machine.cpuTicks(s.io, s.gpa) };
    try stats.write(w, &s.node.table, s.node.started.durationTo(std.Io.Clock.awake.now(s.io)).toNanoseconds(), now);
    const frame = aw.written();
    std.mem.writeInt(u32, frame[4..8], @intCast(frame.len - 8), .little);
    try s.send(frame);
}

/// OPEN: a relay or a process on a thread of its own, in `streams` until
/// that thread ends.
fn openStream(s: *Session, chan: u16, body: []const u8) !void {
    const cfg = s.node.cfg;
    var c: proto.Cursor = .{ .buf = body };
    const kind: proto.Kind = @enumFromInt(try c.int(u8));
    s.streams_mutex.lockUncancelable(s.io);
    const taken = s.streams.contains(chan);
    const full = s.streams.count() >= max_streams;
    s.streams_mutex.unlock(s.io);
    if (taken) return s.sendErr(.protocol, chan, "a stream is open on this channel");
    if (full) return s.sendErr(.unavailable, chan, "too many streams");
    var service_buf: [300]u8 = undefined;
    const target = switch (kind) {
        .exec => {
            if (!cfg.exec) return s.sendErr(.unavailable, chan, "this node runs no programs");
            const p = try proc.Proc.create(s.gpa, s.io, s.sink(), chan);
            addStream(s, chan, .{ .proc = p }) catch |e| {
                p.destroy();
                return e;
            };
            // OPENED before the thread can send anything.
            const opened = [4]u8{ @intFromEnum(proto.Type.opened), 0, @truncate(chan), @truncate(chan >> 8) };
            try s.send(&opened);
            return startStream(s, chan, .{ .proc = p });
        },
        .vk => if (cfg.gpu) cfg.gpu_vk else "",
        .gl => if (cfg.gpu) cfg.gpu_gl else "",
        .smi => if (cfg.gpu) cfg.gpu_smi else "",
        .frames => if (cfg.gpu) cfg.gpu_frames else "",
        .display => if (cfg.display.len != 0) cfg.display else return s.sendErr(.unavailable, chan, "this node shows no apps (no display: node/DISPLAY.md)"),
        .service => config.findService(cfg.services, c.str() catch "", &service_buf) orelse
            return s.sendErr(.unavailable, chan, "this node offers no such service"),
        .watch => {
            const v = s.node.volumes.find(c.str() catch "") orelse return s.sendErr(.unavailable, chan, "this node has no such volume");
            const wt = v.watcher orelse return s.sendErr(.unavailable, chan, "this volume tells no changes (a block volume, or no inotify)");
            const w = try Watch.create(s.gpa, s.io, wt, s.sink(), chan);
            addStream(s, chan, .{ .watch = w }) catch |e| {
                w.destroy();
                return e;
            };
            const opened = [4]u8{ @intFromEnum(proto.Type.opened), 0, @truncate(chan), @truncate(chan >> 8) };
            try s.send(&opened);
            return startStream(s, chan, .{ .watch = w });
        },
        else => "",
    };
    if (!std.mem.startsWith(u8, target, "unix:") and config.splitHostPort(target) == null)
        return s.sendErr(.unavailable, chan, "this node offers no such GPU stream");
    // Connected on the relay's own thread: a connect that hangs must not
    // stall this thread (the session's other streams and remote CPUs).
    const r = try relay.Relay.create(s.gpa, s.io, s.sink(), chan, target, kind == .service);
    addStream(s, chan, .{ .relay = r }) catch |e| {
        r.destroy();
        return e;
    };
    startStream(s, chan, .{ .relay = r });
}

fn addStream(s: *Session, chan: u16, x: Stream) !void {
    s.streams_mutex.lockUncancelable(s.io);
    defer s.streams_mutex.unlock(s.io);
    try s.streams.put(s.gpa, chan, x);
}

fn startStream(s: *Session, chan: u16, x: Stream) void {
    const t = std.Thread.spawn(.{}, streamMain, .{ s, chan, x }) catch |e| {
        s.streams_mutex.lockUncancelable(s.io);
        _ = s.streams.remove(chan);
        s.streams_mutex.unlock(s.io);
        switch (x) {
            inline else => |y| y.destroy(),
        }
        return s.sendErr(.unavailable, chan, @errorName(e)) catch {};
    };
    t.detach();
}

fn streamMain(s: *Session, chan: u16, x: Stream) void {
    switch (x) {
        inline else => |y| y.run(),
    }
    // The session uses a stream only under the lock and waits for this
    // removal before it ends: from here on, s may be gone.
    s.streams_mutex.lockUncancelable(s.io);
    _ = s.streams.remove(chan);
    s.streams_mutex.unlock(s.io);
    switch (x) {
        inline else => |y| y.destroy(),
    }
}

/// A WATCH stream (OPEN kind 7): its thread is subscribed to the volume's
/// Watcher until the stream closes.
const Watch = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    watcher: *volume.Watcher,
    sub: volume.Sub,
    /// The hangup.
    wake: os.Wake,

    fn create(gpa: std.mem.Allocator, io: std.Io, watcher: *volume.Watcher, sink: exec.Sink, chan: u16) !*Watch {
        const wake = try os.Wake.init(true);
        const w = gpa.create(Watch) catch |e| {
            wake.deinit();
            return e;
        };
        w.* = .{ .gpa = gpa, .io = io, .watcher = watcher, .sub = .{ .sink = sink, .chan = chan }, .wake = wake };
        return w;
    }
    fn destroy(w: *Watch) void {
        w.wake.deinit();
        w.gpa.destroy(w);
    }
    fn feed(_: *Watch, _: []const u8) void {}
    fn hangup(w: *Watch) void {
        w.wake.poke();
    }
    fn run(w: *Watch) void {
        w.watcher.subscribe(&w.sub);
        w.wake.wait();
        w.watcher.unsubscribe(&w.sub);
        const f = [4]u8{ @intFromEnum(proto.Type.close), 0, @truncate(w.sub.chan), @truncate(w.sub.chan >> 8) };
        w.sub.sink.send(w.sub.sink.ctx, &f) catch {};
    }
};

/// VOLUME_LIST.
fn sendVolumes(s: *Session) !void {
    const st = s.node.volumes;
    try s.out.reset(.volume_list, 0);
    try s.out.int(u16, @intCast(st.vols.len));
    for (st.vols) |*v| {
        const u = st.usage(v);
        var held: [64]u8 = undefined;
        try s.out.str(v.cfg.name);
        try s.out.int(u8, @intFromBool(v.cfg.block));
        try s.out.int(u64, u.size);
        try s.out.int(u64, u.used);
        try s.out.str(v.cfg.path);
        try s.out.str(if (v.cfg.block) "" else v.cfg.dir);
        try s.out.str(if (v.cfg.block) st.holderNow(v, &held) else "");
    }
    try s.send(s.out.list.items);
}

/// CLAIM -> CLAIMED, or ERROR 3 naming the holder.
fn onClaim(s: *Session, body: []const u8) !void {
    var c: proto.Cursor = .{ .buf = body };
    const name = try c.str();
    const client = try c.int(u64);
    const key = try c.int(u64);
    const holder = c.str() catch "";
    const st = s.node.volumes;
    const v = st.find(name) orelse return s.sendErr(.unavailable, 0, "this node has no such volume");
    if (!v.cfg.block) return s.sendErr(.protocol, 0, "a shared volume is mounted, not claimed");
    if (s.claims[v.index] != 0) return s.sendErr(.protocol, 0, "this connection holds this volume already");
    var held: [64]u8 = undefined;
    const got = st.claim(v, client, key, holder, &held) catch {
        var msg: [160]u8 = undefined;
        return s.sendErr(.busy, 0, std.fmt.bufPrint(&msg, "volume {s} is in use by {s}", .{ name, std.mem.sliceTo(&held, 0) }) catch "the volume is in use");
    };
    s.claims[v.index] = got.key;
    log("volume {s}: claimed by {s}", .{ name, holder });
    try s.out.reset(.claimed, 0);
    try s.out.int(u16, v.index);
    try s.out.int(u64, got.key);
    try s.out.int(u64, got.size);
    try s.out.int(u64, got.image);
    try s.out.int(u64, got.generation);
    try s.send(s.out.list.items);
}

/// VREAD, VWRITE, VFLUSH, VDISCARD: to the I/O pool, answered from there.
fn onVolumeIo(s: *Session, t: proto.Type, body: []const u8) !void {
    var c: proto.Cursor = .{ .buf = body };
    const id = try c.int(u32);
    const h = try c.int(u16);
    const st = s.node.volumes;
    const v = st.at(h);
    if (v == null or h >= max_volumes or s.claims[h] == 0 or !st.holds(v.?, s.claims[h])) {
        try s.out.reset(if (t == .vread) .vdata else .vdone, 0);
        try s.out.int(u32, id);
        try s.out.int(i32, -@as(i32, @intFromEnum(linux.E.BADF)));
        return s.send(s.out.list.items);
    }
    var j: volume.Job = .{ .op = undefined, .id = id, .vol = v.?, .off = 0, .len = 0, .deflate = false, .sink = s.sink(), .inflight = &s.inflight };
    switch (t) {
        .vread => {
            j.op = .read;
            j.off = try c.int(u64);
            j.len = try c.int(u32);
            j.deflate = (try c.int(u8)) & 1 != 0;
        },
        .vwrite => {
            j.op = .write;
            j.off = try c.int(u64);
            j.len = try c.int(u32);
            j.body = try s.gpa.dupe(u8, c.buf[c.pos..]);
        },
        .vflush => j.op = .flush,
        .vdiscard => {
            j.op = .discard;
            j.off = try c.int(u64);
            j.len = try c.int(u64);
        },
        else => unreachable,
    }
    st.pool.submit(j) catch |e| {
        if (j.body.len != 0) s.gpa.free(j.body);
        return e;
    };
}

fn tokenOk(want: []const u8, got: []const u8) bool {
    var diff: u8 = @intFromBool(got.len != want.len);
    for (0..@max(got.len, want.len)) |k| {
        const a = if (k < got.len) got[k] else 0;
        const b = if (k < want.len) want[k] else 0;
        diff |= a ^ b;
    }
    return diff == 0;
}

fn originOk(allowed: []const []const u8, origin: []const u8) bool {
    for (allowed) |o| if (std.mem.eql(u8, o, "*") or std.mem.eql(u8, o, origin)) return true;
    return false;
}

/// The HTTP request of a WebSocket, answered with the upgrade.
fn upgrade(s: *Session, allowed: []const []const u8) !void {
    var http = std.http.Server.init(&s.conn.reader.interface, &s.conn.writer.interface);
    var req = try http.receiveHead();
    var origin: ?[]const u8 = null;
    var it = req.iterateHeaders();
    while (it.next()) |hd| if (std.ascii.eqlIgnoreCase(hd.name, "origin")) {
        origin = hd.value;
    };
    // Browsers always send Origin; Node's WebSocket sends none.
    if (origin) |o| if (!originOk(allowed, o)) {
        log("refused origin {s}", .{o});
        try req.respond("origin not allowed\n", .{ .status = .forbidden, .keep_alive = false });
        return error.OriginRefused;
    };
    const key = switch (req.upgradeRequested()) {
        .websocket => |k| k orelse return error.NoWebSocketKey,
        else => {
            try req.respond("kwnode: connect with a WebSocket\n", .{ .status = .upgrade_required, .keep_alive = false });
            return error.NotWebSocket;
        },
    };
    var ws = try req.respondWebSocket(.{ .key = key });
    try ws.flush();
    s.conn.ws = ws;
}

test "tokens and origins" {
    try std.testing.expect(tokenOk("s3cret", "s3cret"));
    for ([_][]const u8{ "", "s3cre", "s3cret!", "S3cret", "s3cret\x00" }) |t| try std.testing.expect(!tokenOk("s3cret", t));
    try std.testing.expect(originOk(&.{ "https://a.example", "http://localhost:3000" }, "http://localhost:3000"));
    try std.testing.expect(!originOk(&.{"https://a.example"}, "https://a.example.evil"));
    try std.testing.expect(originOk(&.{"*"}, "https://any"));
    try std.testing.expect(!originOk(&.{}, "https://any"));
}
