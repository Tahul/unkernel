// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode: rents this machine's cores, memory and GPU to an unkernel guest.
//!
//!   kwnode [--config kwnode.toml] [--check]
//!
//! One port serves raw TCP (the magic "KWN1", then length-prefixed frames)
//! and WebSocket (one binary message per frame). node/README.md, PROTOCOL.md.

const std = @import("std");
const builtin = @import("builtin");
const config = @import("config.zig");
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const swap = @import("swap.zig");

var io: std.Io = undefined;
var cfg: config.Config = .{};
var net_sim: proto.NetSim = .{};

/// A guest's lease (node/PROTOCOL.md, LEASE and JOIN): the session that
/// leased and the sessions that joined it hold it; it ends with the last of
/// them. Several guests lease at once, within the configured cores and ram.
const Lease = struct {
    active: bool = false,
    id: u32 = 0,
    key: u64 = 0,
    cores: u16 = 0,
    ram: u64 = 0,
    sessions: u32 = 0,
    joined: [32]bool = @splat(false),
    /// The swap store (BLK_*), any session of the lease may use it.
    store: ?swap.Store = null,
    /// Held around every use of store.
    store_mutex: std.Io.Mutex = .init,
};
const max_leases = 32;
/// Held around leases (not their stores).
var lease_mutex: std.Io.Mutex = .init;
var leases: [max_leases]Lease = @splat(.{});
/// JOIN's core for a member without one (the swap disk's connection).
const no_core: u16 = 0xffff;
var lease_seq: u32 = 0;

/// The cores and memory no lease holds (lease_mutex held).
fn freeLocked() struct { cores: u16, ram: u64 } {
    var cores: u16 = cfg.cores;
    var ram: u64 = cfg.ram;
    for (&leases) |*l| if (l.active) {
        cores -|= l.cores;
        ram -|= l.ram;
    };
    return .{ .cores = cores, .ram = ram };
}

fn freeNow() struct { cores: u16, ram: u64 } {
    lease_mutex.lockUncancelable(io);
    defer lease_mutex.unlock(io);
    const f = freeLocked();
    return .{ .cores = f.cores, .ram = f.ram };
}

fn log(comptime fmt: []const u8, args: anytype) void {
    var buf: [1024]u8 = undefined;
    const s = std.fmt.bufPrint(&buf, "kwnode: " ++ fmt ++ "\n", args) catch return;
    std.Io.File.stderr().writeStreamingAll(io, s) catch {};
}

const Machine = struct { cpus: usize, mem_total: u64, mem_available: u64 };

/// A small procfs or cgroupfs file (their sizes read 0, so streamed).
fn readSmall(gpa: std.mem.Allocator, path: []const u8) ?[]u8 {
    const f = std.Io.Dir.cwd().openFile(io, path, .{}) catch return null;
    defer f.close(io);
    var buf: [4096]u8 = undefined;
    var r = f.readerStreaming(io, &buf);
    return r.interface.allocRemaining(gpa, .limited(1 << 16)) catch null;
}

/// What this machine can give: its CPUs and memory, within its cgroup's
/// limits (cgroup v2 cpu.max, memory.max) when it runs in a container.
fn probe(gpa: std.mem.Allocator) Machine {
    var m: Machine = .{ .cpus = std.Thread.getCpuCount() catch 1, .mem_total = 0, .mem_available = 0 };
    procMeminfo(gpa, &m);
    {
        if (readSmall(gpa, "/sys/fs/cgroup/memory.max")) |t| {
            defer gpa.free(t);
            if (std.fmt.parseInt(u64, std.mem.trim(u8, t, " \n"), 10)) |lim| {
                if (m.mem_total == 0 or lim < m.mem_total) m.mem_total = lim;
                if (m.mem_available == 0 or lim < m.mem_available) m.mem_available = lim;
            } else |_| {}
        }
        if (readSmall(gpa, "/sys/fs/cgroup/cpu.max")) |t| {
            defer gpa.free(t);
            var it = std.mem.tokenizeAny(u8, t, " \n");
            const quota = std.fmt.parseInt(u64, it.next() orelse "max", 10) catch 0;
            const period = std.fmt.parseInt(u64, it.next() orelse "0", 10) catch 0;
            if (quota != 0 and period != 0) m.cpus = @max(1, @min(m.cpus, quota / period));
        }
    }
    return m;
}

fn procMeminfo(gpa: std.mem.Allocator, m: *Machine) void {
    const text = readSmall(gpa, "/proc/meminfo") orelse return;
    defer gpa.free(text);
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |line| {
        const kb = struct {
            fn f(l: []const u8, key: []const u8) ?u64 {
                if (!std.mem.startsWith(u8, l, key)) return null;
                var t = std.mem.tokenizeAny(u8, l[key.len..], " \t");
                return (std.fmt.parseInt(u64, t.next() orelse return null, 10) catch return null) * 1024;
            }
        }.f;
        if (kb(line, "MemTotal:")) |v| m.mem_total = v;
        if (kb(line, "MemAvailable:")) |v| m.mem_available = v;
    }
}

pub fn main(init: std.process.Init) !u8 {
    io = init.io;
    const gpa = init.gpa;
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);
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
    cfg = config.parse(arena, text, &diag) catch |e| {
        log("{s}:{d}: {s} ({s})", .{ path, diag.line, diag.msg, @errorName(e) });
        return 2;
    };

    // Refuse what this machine cannot give.
    const m = probe(gpa);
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
    log("{s}: {d} cores, {d} MiB, gpu {s}, executor native kwemu ({s})", .{
        cfg.name, cfg.cores, cfg.ram >> 20, if (cfg.gpu) "on" else "off", @tagName(builtin.cpu.arch),
    });
    if (check_only) return 0;

    if (init.environ_map.get("KWNODE_NET")) |s| {
        net_sim = proto.NetSim.parse(s);
        if (net_sim.active()) log("simulating KWNODE_NET={s}", .{s});
    }
    const addr = try std.Io.net.IpAddress.parse(hp.host, hp.port);
    var server = try addr.listen(io, .{ .reuse_address = true });
    defer server.deinit(io);
    log("listening on {s}:{d}", .{ hp.host, hp.port });
    log("url: ws://{s}:{d}/#token={s}  (raw: {s}:{d})", .{ hp.host, hp.port, cfg.token, hp.host, hp.port });

    while (true) {
        const stream = server.accept(io) catch |e| {
            log("accept: {s}", .{@errorName(e)});
            continue;
        };
        const t = std.Thread.spawn(.{}, serve, .{ gpa, stream }) catch |e| {
            log("thread: {s}", .{@errorName(e)});
            stream.close(io);
            continue;
        };
        t.detach();
    }
}

/// Sends from several threads (the executor and the GPU relays) go one at a time.
const Session = struct {
    gpa: std.mem.Allocator,
    conn: proto.Conn,
    send_mutex: std.Io.Mutex = .init,
    leased_cores: u16 = 0,
    leased_ram: u64 = 0,
    leased: bool = false,
    /// Its lease in `leases` (while leased).
    lease: *Lease = undefined,
    /// The channels (cores) this session may RUN: [chan_lo, chan_hi).
    chan_lo: u16 = 0,
    chan_hi: u16 = 0,
    /// A joiner's core (released at its end).
    joined_core: ?u16 = null,
    cores: [32]?*exec.Core = @splat(null),
    /// Each core's executor thread (started at its first RUN).
    execs: [32]?*Exec = @splat(null),
    /// RUNs on executor threads now.
    inflight: std.atomic.Value(u32) = .init(0),
    busy: [32]bool = @splat(false),
    relays: std.AutoHashMapUnmanaged(u16, *Relay) = .empty,
    relay_mutex: std.Io.Mutex = .init,

    fn send(s: *Session, frame: []const u8) !void {
        s.send_mutex.lockUncancelable(io);
        defer s.send_mutex.unlock(io);
        try s.conn.send(frame);
    }

    fn sendErr(s: *Session, code: proto.ErrCode, chan: u16, msg: []const u8) void {
        var b = proto.Builder.init(s.gpa, .err, chan) catch return;
        defer b.deinit();
        b.int(u16, @intFromEnum(code)) catch return;
        b.str(msg) catch return;
        s.send(b.list.items) catch {};
    }
};

fn serve(gpa: std.mem.Allocator, stream: std.Io.net.Stream) void {
    const rbuf = gpa.alloc(u8, proto.max_frame + 64) catch return stream.close(io);
    defer gpa.free(rbuf);
    var wbuf: [64 << 10]u8 = undefined;
    const s = gpa.create(Session) catch return stream.close(io);
    defer gpa.destroy(s);
    s.* = .{ .gpa = gpa, .conn = undefined };
    s.conn.init(io, stream, rbuf, &wbuf);
    s.conn.net = net_sim;
    defer s.conn.close();
    session(s) catch |e| switch (e) {
        error.EndOfStream, error.ReadFailed, error.ConnectionClose => {},
        else => log("session: {s}", .{@errorName(e)}),
    };
    // Relays end when their sockets close.
    s.relay_mutex.lockUncancelable(io);
    var it = s.relays.valueIterator();
    while (it.next()) |r| r.*.stream.shutdown(io, .both) catch {};
    s.relay_mutex.unlock(io);
    // Each relay's thread removes itself; the session outlives them.
    while (true) {
        s.relay_mutex.lockUncancelable(io);
        const n = s.relays.count();
        s.relay_mutex.unlock(io);
        if (n == 0) break;
        std.Io.sleep(io, .fromNanoseconds(std.time.ns_per_ms), .awake) catch {};
    }
    s.relays.deinit(s.gpa);
    // Stop the cores' runs and wait for their threads.
    for (s.cores) |c| if (c) |core| @atomicStore(u32, &core.irq, 1, .monotonic);
    while (s.inflight.load(.acquire) != 0) std.Io.sleep(io, .fromNanoseconds(std.time.ns_per_ms), .awake) catch {};
    for (s.execs) |e| if (e) |ex| ex.quit();
    for (s.cores) |c| if (c) |core| core.deinit();
    if (s.leased) {
        const l = s.lease;
        lease_mutex.lockUncancelable(io);
        if (s.joined_core) |jc| if (jc != no_core) {
            l.joined[jc] = false;
        };
        l.sessions -= 1;
        const ended = l.sessions == 0;
        const id = l.id;
        if (ended) {
            l.store_mutex.lockUncancelable(io);
            if (l.store) |*st| st.deinit();
            l.store = null;
            l.store_mutex.unlock(io);
            l.active = false;
        }
        const f = freeLocked();
        lease_mutex.unlock(io);
        if (ended) log("lease {d} ended ({d} cores, {d} MiB free)", .{ id, f.cores, f.ram >> 20 });
    }
}

fn session(s: *Session) !void {
    const r = &s.conn.reader.interface;
    const first = try r.peek(4);
    if (std.mem.eql(u8, first, proto.raw_magic)) {
        r.toss(4);
    } else if (std.mem.eql(u8, first, "GET ")) {
        try upgrade(s);
    } else return error.UnknownProtocol;

    // HELLO -> OFFER
    const hello = try s.conn.recv();
    const h = try proto.header(hello);
    if (h.t != .hello) return s.sendErr(.protocol, 0, "expected hello");
    var cur: proto.Cursor = .{ .buf = hello[4..] };
    const ver = try cur.int(u16);
    const token = try cur.str();
    const client = cur.str() catch "";
    if (ver != proto.version) return s.sendErr(.version, 0, "protocol version mismatch");
    if (!tokenOk(token)) return s.sendErr(.auth, 0, "bad token");
    log("client {s} connected", .{client});
    {
        // What no lease holds now: a guest leases at most that.
        const free = freeNow();
        var b = try proto.Builder.init(s.gpa, .offer, 0);
        defer b.deinit();
        try b.int(u16, proto.version);
        try b.int(u16, free.cores);
        var flags: u32 = proto.offer_exec_native;
        if (cfg.gpu) flags |= proto.offer_gpu_vk;
        if (cfg.gpu and cfg.gpu_gl.len != 0) flags |= proto.offer_gpu_gl;
        if (cfg.gpu and cfg.gpu_smi.len != 0) flags |= proto.offer_gpu_smi;
        try b.int(u32, flags);
        try b.int(u64, free.ram);
        try b.str(cfg.name);
        try b.str(@tagName(builtin.cpu.arch));
        try s.send(b.list.items);
    }

    var out = try proto.Builder.init(s.gpa, .event, 0);
    defer out.deinit();
    while (true) {
        const f = try s.conn.recv();
        const fh = try proto.header(f);
        const body = f[4..];
        switch (fh.t) {
            .ping => {
                try out.reset(.pong, fh.chan);
                try out.bytes(body);
                try s.send(out.list.items);
            },
            .lease => {
                var c: proto.Cursor = .{ .buf = body };
                const cores = try c.int(u16);
                const ram = try c.int(u64);
                if (s.leased) {
                    s.sendErr(.protocol, 0, "already leased");
                    continue;
                }
                // 0 cores: a lease for the GPU alone.
                if (cores > cfg.cores or ram > cfg.ram) {
                    s.sendErr(.too_much, 0, "asked for more than this node offers");
                    continue;
                }
                lease_mutex.lockUncancelable(io);
                const free = freeLocked();
                // 0 ram with cores: all the memory free now.
                const want_ram = if (ram == 0 and cores != 0) free.ram else ram;
                var slot: ?*Lease = null;
                for (&leases) |*l| if (!l.active) {
                    slot = l;
                    break;
                };
                const fits = cores <= free.cores and want_ram <= free.ram and (cores == 0 or want_ram != 0);
                if (slot != null and fits) {
                    lease_seq += 1;
                    slot.?.* = .{ .active = true, .id = lease_seq, .key = randomKey(), .cores = cores, .ram = want_ram, .sessions = 1 };
                }
                const id = lease_seq;
                lease_mutex.unlock(io);
                if (slot == null or !fits) {
                    var msg: [160]u8 = undefined;
                    s.sendErr(.busy, 0, if (slot == null) "this node has too many guests" else std.fmt.bufPrint(&msg, "other guests lease this node: {d} cores and {d} MiB are free", .{ free.cores, free.ram >> 20 }) catch "other guests lease this node");
                    continue;
                }
                const l = slot.?;
                const key = l.key;
                s.lease = l;
                s.leased = true;
                s.leased_cores = cores;
                s.leased_ram = want_ram;
                s.chan_hi = cores;
                // The cores' page caches first; what is left is the swap store.
                const cache = @min(s.leased_ram, @as(u64, cores) * proto.core_cache);
                const swap_bytes = (s.leased_ram - cache) & ~@as(u64, proto.page_size - 1);
                if (swap_bytes != 0) {
                    l.store_mutex.lockUncancelable(io);
                    l.store = swap.Store.init(std.heap.page_allocator, swap_bytes);
                    l.store_mutex.unlock(io);
                }
                log("lease {d}: {d} cores, {d} MiB ({d} MiB of it swap)", .{ id, cores, s.leased_ram >> 20, swap_bytes >> 20 });
                try out.reset(.leased, 0);
                try out.int(u32, id);
                try out.int(u16, cores);
                try out.int(u64, s.leased_ram);
                try out.int(u64, key);
                try out.int(u64, swap_bytes);
                try s.send(out.list.items);
            },
            .blk_read, .blk_write, .blk_discard => if (s.leased) try blk(s, fh.t, body, &out) else s.sendErr(.no_lease, 0, "lease first"),
            .join => {
                var c: proto.Cursor = .{ .buf = body };
                const id = try c.int(u32);
                const key = try c.int(u64);
                const core = try c.int(u16);
                if (s.leased) {
                    s.sendErr(.protocol, 0, "already leased");
                    continue;
                }
                lease_mutex.lockUncancelable(io);
                var found: ?*Lease = null;
                for (&leases) |*l| if (l.active and l.id == id and l.key == key) {
                    found = l;
                    break;
                };
                const ok = if (found) |l| core == no_core or (core < l.cores and !l.joined[core]) else false;
                var cores: u16 = 0;
                var ram: u64 = 0;
                if (ok) {
                    const l = found.?;
                    if (core != no_core) l.joined[core] = true;
                    l.sessions += 1;
                    cores = l.cores;
                    ram = l.ram;
                }
                lease_mutex.unlock(io);
                if (!ok) {
                    s.sendErr(.no_lease, 0, "no such lease or core");
                    continue;
                }
                s.lease = found.?;
                s.leased = true;
                s.joined_core = core;
                s.leased_cores = cores;
                s.leased_ram = ram;
                s.chan_lo = if (core == no_core) 0 else core;
                s.chan_hi = if (core == no_core) 0 else core + 1;
                try out.reset(.joined, 0);
                try out.int(u16, core);
                try s.send(out.list.items);
            },
            .sync => {
                // Between runs (the client's CPU is in its kernel): on this thread.
                if (fh.chan < 32 and !s.busy[fh.chan]) if (s.cores[fh.chan]) |core| {
                    try core.sync(&out, fh.chan, .{ .ctx = s, .send = sinkSend });
                    try s.send(out.list.items);
                    continue;
                };
                try out.reset(.synced, fh.chan);
                try out.int(u32, 0);
                try s.send(out.list.items);
            },
            .interrupt => {
                if (fh.chan < 32) if (s.cores[fh.chan]) |core| @atomicStore(u32, &core.irq, 1, .monotonic);
            },
            .run => {
                if (!s.leased or fh.chan < s.chan_lo or fh.chan >= s.chan_hi) {
                    s.sendErr(.no_lease, fh.chan, "no leased core on this channel");
                    continue;
                }
                if (s.busy[fh.chan]) {
                    s.sendErr(.protocol, fh.chan, "a RUN is already running on this core");
                    continue;
                }
                const core = s.cores[fh.chan] orelse blk: {
                    const c = exec.Core.init(s.gpa, s.leased_ram / s.leased_cores) catch {
                        s.sendErr(.unavailable, fh.chan, "cannot allocate the core");
                        continue;
                    };
                    s.cores[fh.chan] = c;
                    break :blk c;
                };
                // On its own thread, so that INTERRUPT is read meanwhile. An
                // interrupt from before this RUN is stale (the client checks
                // its CPU's pending word before it sends a RUN).
                @atomicStore(u32, &core.irq, 0, .monotonic);
                const ex = s.execs[fh.chan] orelse blk: {
                    const e = try s.gpa.create(Exec);
                    e.* = .{ .s = s, .core = core, .chan = fh.chan };
                    e.thread = std.Thread.spawn(.{}, Exec.loop, .{e}) catch |err| {
                        s.gpa.destroy(e);
                        s.sendErr(.unavailable, fh.chan, @errorName(err));
                        continue;
                    };
                    s.execs[fh.chan] = e;
                    break :blk e;
                };
                ex.body.clearRetainingCapacity();
                try ex.body.appendSlice(s.gpa, body);
                s.busy[fh.chan] = true;
                _ = s.inflight.fetchAdd(1, .acq_rel);
                ex.state.store(1, .release);
                io.futexWake(u32, &ex.state.raw, 1);
            },
            .open => if (s.leased) try openRelay(s, fh.chan, body) else s.sendErr(.no_lease, fh.chan, "lease first"),
            .data => {
                s.relay_mutex.lockUncancelable(io);
                const rl = s.relays.get(fh.chan);
                s.relay_mutex.unlock(io);
                if (rl) |relay| {
                    relay.writer.interface.writeAll(body) catch {};
                    relay.writer.interface.flush() catch {};
                }
            },
            .close => {
                s.relay_mutex.lockUncancelable(io);
                const rl = s.relays.get(fh.chan);
                s.relay_mutex.unlock(io);
                // A half-close: the renderer reads EOF and may still answer.
                if (rl) |relay| relay.stream.shutdown(io, .send) catch {};
            },
            else => s.sendErr(.protocol, fh.chan, "unexpected message"),
        }
    }
}

/// BLK_READ, BLK_WRITE and BLK_DISCARD on the swap store, answered in order.
fn blk(s: *Session, t: proto.Type, body: []const u8, out: *proto.Builder) !void {
    var c: proto.Cursor = .{ .buf = body };
    const id = try c.int(u32);
    const off = try c.int(u64);
    const len = try c.int(u32);
    const l = s.lease;
    l.store_mutex.lockUncancelable(io);
    defer l.store_mutex.unlock(io);
    const st = if (l.store) |*x| x else {
        try out.reset(if (t == .blk_read) .blk_data else .blk_done, 0);
        try out.int(u32, id);
        try out.int(i32, -19); // ENODEV
        return s.send(out.list.items);
    };
    var status: i32 = 0;
    switch (t) {
        .blk_read => {
            try out.reset(.blk_data, 0);
            try out.int(u32, id);
            const at = out.len();
            try out.int(i32, 0);
            const start = out.len();
            try out.list.resize(s.gpa, start + len);
            st.read(off, out.list.items[start..][0..len]) catch {
                out.list.shrinkRetainingCapacity(at);
                try out.int(i32, -5); // EIO
            };
            return s.send(out.list.items);
        },
        .blk_write => st.write(off, try c.take(len)) catch |e| {
            status = if (e == error.OutOfMemory) -28 else -5; // ENOSPC, EIO
        },
        .blk_discard => st.discard(off, len),
        else => unreachable,
    }
    try out.reset(.blk_done, 0);
    try out.int(u32, id);
    try out.int(i32, status);
    try s.send(out.list.items);
}

/// A core's executor: one thread for all its RUNs (a thread per RUN cost
/// more than the run itself for a syscall), woken through `state`.
const Exec = struct {
    s: *Session,
    core: *exec.Core,
    chan: u16,
    body: std.ArrayList(u8) = .empty,
    /// 0 idle, 1 a RUN in `body`, 2 quit.
    state: std.atomic.Value(u32) = .init(0),
    thread: ?std.Thread = null,

    fn loop(e: *Exec) void {
        var out = proto.Builder.init(e.s.gpa, .event, e.chan) catch return;
        defer out.deinit();
        while (true) {
            var st = e.state.load(.acquire);
            while (st == 0) {
                io.futexWaitUncancelable(u32, &e.state.raw, 0);
                st = e.state.load(.acquire);
            }
            if (st == 2) return;
            e.runOne(&out);
        }
    }

    fn runOne(e: *Exec, out: *proto.Builder) void {
        const s = e.s;
        defer _ = s.inflight.fetchSub(1, .acq_rel);
        const r = e.core.run(io, e.body.items, out, e.chan, .{ .ctx = s, .send = sinkSend });
        // Idle before the answer: the client sends its next RUN as soon as it
        // has it, and that RUN's dispatch must not be undone here.
        e.state.store(0, .release);
        @atomicStore(bool, &s.busy[e.chan], false, .release);
        r catch |err| {
            log("run: {s}", .{@errorName(err)});
            s.sendErr(.unavailable, e.chan, @errorName(err));
            return;
        };
        s.send(out.list.items) catch {};
    }

    fn quit(e: *Exec) void {
        e.state.store(2, .release);
        io.futexWake(u32, &e.state.raw, 1);
        if (e.thread) |th| th.join();
        e.body.deinit(e.s.gpa);
        e.s.gpa.destroy(e);
    }
};

fn sinkSend(ctx: *anyopaque, frame: []const u8) anyerror!void {
    const s: *Session = @ptrCast(@alignCast(ctx));
    try s.send(frame);
}

fn randomKey() u64 {
    var b: [8]u8 = undefined;
    io.random(&b);
    return std.mem.readInt(u64, &b, .little);
}

fn tokenOk(got: []const u8) bool {
    const want = cfg.token;
    var diff: u8 = @intFromBool(got.len != want.len);
    for (0..@max(got.len, want.len)) |k| {
        const a = if (k < got.len) got[k] else 0;
        const b = if (k < want.len) want[k] else 0;
        diff |= a ^ b;
    }
    return diff == 0;
}

fn originOk(origin: []const u8) bool {
    for (cfg.allow_origins) |o| if (std.mem.eql(u8, o, "*") or std.mem.eql(u8, o, origin)) return true;
    return false;
}

fn upgrade(s: *Session) !void {
    var http = std.http.Server.init(&s.conn.reader.interface, &s.conn.writer.interface);
    var req = try http.receiveHead();
    var origin: ?[]const u8 = null;
    var it = req.iterateHeaders();
    while (it.next()) |hd| if (std.ascii.eqlIgnoreCase(hd.name, "origin")) {
        origin = hd.value;
    };
    // Browsers always send Origin; Node's WebSocket sends none.
    if (origin) |o| if (!originOk(o)) {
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

const Relay = struct {
    stream: std.Io.net.Stream,
    writer: std.Io.net.Stream.Writer,
    wbuf: [16 << 10]u8 = undefined,
};

fn openRelay(s: *Session, chan: u16, body: []const u8) !void {
    var c: proto.Cursor = .{ .buf = body };
    const kind: proto.Kind = @enumFromInt(try c.int(u8));
    const target = switch (kind) {
        .vk => if (cfg.gpu) cfg.gpu_vk else "",
        .gl => if (cfg.gpu) cfg.gpu_gl else "",
        .smi => if (cfg.gpu) cfg.gpu_smi else "",
        _ => "",
    };
    const stream = if (std.mem.startsWith(u8, target, "unix:")) blk: {
        const ua = std.Io.net.UnixAddress.init(target[5..]) catch return s.sendErr(.unavailable, chan, "bad GPU socket path");
        break :blk ua.connect(io) catch return s.sendErr(.unavailable, chan, "the GPU renderer is not running");
    } else blk: {
        const hp = config.splitHostPort(target) orelse return s.sendErr(.unavailable, chan, "this node offers no such GPU stream");
        const addr = std.Io.net.IpAddress.parse(hp.host, hp.port) catch return s.sendErr(.unavailable, chan, "bad GPU address");
        const st = addr.connect(io, .{ .mode = .stream }) catch return s.sendErr(.unavailable, chan, "the GPU renderer is not running");
        proto.setNoDelay(st);
        break :blk st;
    };
    const relay = try s.gpa.create(Relay);
    relay.* = .{ .stream = stream, .writer = undefined };
    relay.writer = stream.writer(io, &relay.wbuf);
    s.relay_mutex.lockUncancelable(io);
    s.relays.put(s.gpa, chan, relay) catch {};
    s.relay_mutex.unlock(io);
    var b = try proto.Builder.init(s.gpa, .opened, chan);
    defer b.deinit();
    try s.send(b.list.items);
    const t = try std.Thread.spawn(.{}, pumpRelay, .{ s, chan, relay });
    t.detach();
}

/// Renderer -> client, until the renderer's socket closes.
fn pumpRelay(s: *Session, chan: u16, relay: *Relay) void {
    var rbuf: [64 << 10]u8 = undefined;
    var frame: [4 + (64 << 10)]u8 = undefined;
    var rd = relay.stream.reader(io, &rbuf);
    frame[0] = @intFromEnum(proto.Type.data);
    frame[1] = 0;
    std.mem.writeInt(u16, frame[2..4], chan, .little);
    while (true) {
        // What is buffered goes at once; the socket is read only when nothing
        // is (readVec would hold a reply's tail until the renderer sent more).
        const got = rd.interface.peekGreedy(1) catch break;
        const n = @min(got.len, frame.len - 4);
        @memcpy(frame[4..][0..n], got[0..n]);
        rd.interface.toss(n);
        s.send(frame[0 .. 4 + n]) catch break;
    }
    frame[0] = @intFromEnum(proto.Type.close);
    s.send(frame[0..4]) catch {};
    s.relay_mutex.lockUncancelable(io);
    _ = s.relays.remove(chan);
    s.relay_mutex.unlock(io);
    relay.stream.close(io);
    s.gpa.destroy(relay);
}

test {
    _ = config;
    _ = proto;
    _ = swap;
}
