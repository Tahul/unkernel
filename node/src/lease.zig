// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! Leases (node/PROTOCOL.md, Handshake and lease): the node's cores and
//! memory shared between guests. A guest's connection leases part of them;
//! its other connections join that lease, each as one core (or none: the
//! swap disk's). The lease ends with the connection that leased (a browser
//! closes a page's own sockets at once, its busy workers' only 2 s later,
//! after a reloaded page leased again) or its last one: its cores, memory
//! and swap store are free at once and its other connections are shut
//! down. Each core of a lease is run by one connection at a time.
//!
//! Threads and locks: every connection's thread calls in. `Table.mutex`
//! guards the slots (all but their stores), every Member's links and
//! claims, and the live list; `Lease.store_mutex` guards a lease's store
//! and is taken after `Table.mutex` when both are held. A slot is reused
//! only once its last member left, so a member's `lease` stays valid while
//! it is in it.

const std = @import("std");
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const swap = @import("swap.zig");
const transport = @import("transport.zig");
const Traffic = @import("stats.zig").Traffic;

/// A guest has at most 32 CPUs.
pub const max_cores = 32;
pub const max_leases = 32;
/// Connections at once (each is a thread; more are refused at accept).
pub const max_connections = 1024;
/// JOIN's core for a member without one (the swap disk's connection).
pub const no_core: u16 = 0xffff;

/// A connection's part in the table (session.zig embeds one).
pub const Member = struct {
    conn: *transport.Conn,
    /// What it moved (any of its threads counts).
    traffic: Traffic = .{},
    /// Its cores, by channel (stored atomically: STATS reads them).
    cores: [max_cores]?*exec.Core = @splat(null),
    /// Its lease, while it is in one (its own thread reads it unlocked).
    lease: ?*Lease = null,
    /// It leased: its end ends the lease.
    owner: bool = false,
    /// The cores it runs: bit k for core k.
    claimed: u32 = 0,
    next_member: ?*Member = null,
    next_live: ?*Member = null,
    /// Before its hello: when the watchdog shuts it down (ns, awake clock;
    /// 0 after the hello).
    hello_by: i96 = 0,

    /// Adds its cores' counters to `cs`.
    pub fn mergeCores(m: *const Member, cs: *[max_cores]exec.Stats) void {
        for (&m.cores, cs) |*c, *st| if (@atomicLoad(?*exec.Core, c, .acquire)) |core| st.merge(core.stats.load());
    }
};

pub const Lease = struct {
    /// The slot is in use: until its last member is gone.
    active: bool = false,
    /// Its cores, memory and store are free; its members are being shut down.
    ended: bool = false,
    members: ?*Member = null,
    id: u32 = 0,
    key: u64 = 0,
    cores: u16 = 0,
    ram: u64 = 0,
    sessions: u32 = 0,
    /// Cores a member runs: bit k for core k.
    claimed: u32 = 0,
    /// The swap store (BLK_*), any member may use it.
    store: ?swap.Store = null,
    store_mutex: std.Io.Mutex = .init,
    /// What the members that left moved, and their cores did (STATS).
    traffic: Traffic = .{},
    core_stats: [max_cores]exec.Stats = @splat(.{}),

    /// BLK_READ, BLK_WRITE, BLK_DISCARD, BLK_READZ and BLK_WRITEZ on the
    /// swap store: the answer into `out`.
    pub fn blk(l: *Lease, io: std.Io, gpa: std.mem.Allocator, t: proto.Type, body: []const u8, out: *proto.Builder) !void {
        var c: proto.Cursor = .{ .buf = body };
        const id = try c.int(u32);
        const off = try c.int(u64);
        const len = try c.int(u32);
        const reply: proto.Type = switch (t) {
            .blk_read => .blk_data,
            .blk_readz => .blk_dataz,
            else => .blk_done,
        };
        try out.reset(reply, 0);
        try out.int(u32, id);
        const status_at = out.len();
        try out.int(i32, 0);
        l.store_mutex.lockUncancelable(io);
        defer l.store_mutex.unlock(io);
        const st = if (l.store) |*s| s else return out.patch32(status_at, @bitCast(@as(i32, -19))); // ENODEV
        // EINVAL: the answer, or a packed write unpacked, would not fit a frame.
        if (t != .blk_write and t != .blk_discard and len > swap.max_packed) return out.patch32(status_at, @bitCast(@as(i32, -22)));
        const status: i32 = switch (t) {
            .blk_read => read: {
                try out.list.resize(gpa, out.len() + len);
                st.read(off, out.list.items[out.len() - len ..]) catch break :read -5; // EIO
                return;
            },
            .blk_readz => if (st.readPacked(off, len, &out.list, gpa)) return else |_| -5,
            .blk_write => if (st.write(off, try c.take(len))) 0 else |_| -5,
            .blk_writez => if (st.writePacked(off, len, c.buf[c.pos..])) 0 else |e| switch (e) {
                error.OutOfMemory => -28, // ENOSPC
                else => -5,
            },
            .blk_discard => discard: {
                st.discard(off, len);
                break :discard 0;
            },
            else => unreachable,
        };
        // An error status carries no data.
        out.list.shrinkRetainingCapacity(status_at + 4);
        out.patch32(status_at, @bitCast(status));
    }
};

pub const Free = struct { cores: u16, ram: u64 };

pub const Grant = struct { lease: *Lease, id: u32, key: u64, ram: u64, swap: u64 };

pub const Table = struct {
    io: std.Io,
    /// What the node offers (config cores and ram).
    cores: u16,
    ram: u64,
    mutex: std.Io.Mutex = .init,
    slots: [max_leases]Lease = @splat(.{}),
    seq: u32 = 0,
    /// Every connection (Member.next_live), and what the ended ones moved.
    live: ?*Member = null,
    connections: u32 = 0,
    retired: Traffic = .{},

    /// A new connection; false if there are too many.
    pub fn add(t: *Table, m: *Member) bool {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        if (t.connections >= max_connections) return false;
        t.connections += 1;
        m.next_live = t.live;
        t.live = m;
        return true;
    }

    /// A connection's end (after it left its lease).
    pub fn remove(t: *Table, m: *Member) void {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        var p = &t.live;
        while (p.*) |x| : (p = &x.next_live) if (x == m) {
            p.* = m.next_live;
            t.connections -= 1;
            break;
        };
        t.retired.merge(&m.traffic);
    }

    /// Shuts down the connections whose hello is late (the watchdog).
    pub fn expireHellos(t: *Table, now: i96) void {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        var it = t.live;
        while (it) |m| : (it = m.next_live) if (m.hello_by != 0 and now >= m.hello_by) {
            m.hello_by = 0;
            m.conn.shutdown();
        };
    }

    /// Marks `m`'s hello done (its own thread).
    pub fn helloDone(t: *Table, m: *Member) void {
        t.mutex.lockUncancelable(t.io);
        m.hello_by = 0;
        t.mutex.unlock(t.io);
    }

    fn freeLocked(t: *const Table) Free {
        var f: Free = .{ .cores = t.cores, .ram = t.ram };
        for (&t.slots) |*l| if (l.active and !l.ended) {
            f.cores -|= l.cores;
            f.ram -|= l.ram;
        };
        return f;
    }

    /// The cores and memory no lease holds.
    pub fn free(t: *Table) Free {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        return t.freeLocked();
    }

    pub const GrantError = error{ TooMuch, TooManyLeases, Busy };

    /// LEASE: `cores` (0: the GPU alone) and `ram` (0 with cores: all that
    /// is free) for `m`, with a swap store of what the cores' page caches
    /// leave. Busy: other leases hold it (`free` says what is left).
    pub fn grant(t: *Table, gpa: std.mem.Allocator, m: *Member, cores: u16, ram: u64, free_out: *Free) GrantError!Grant {
        if (cores > t.cores or ram > t.ram) return error.TooMuch;
        t.mutex.lockUncancelable(t.io);
        const f = t.freeLocked();
        free_out.* = f;
        const want_ram = if (ram == 0 and cores != 0) f.ram else ram;
        const slot = for (&t.slots) |*l| {
            if (!l.active) break l;
        } else {
            t.mutex.unlock(t.io);
            return error.TooManyLeases;
        };
        if (cores > f.cores or want_ram > f.ram or (cores != 0 and want_ram == 0)) {
            t.mutex.unlock(t.io);
            return error.Busy;
        }
        t.seq += 1;
        slot.* = .{ .active = true, .id = t.seq, .key = randomKey(t.io), .cores = cores, .ram = want_ram, .sessions = 1, .members = m };
        m.next_member = null;
        m.lease = slot;
        m.owner = true;
        t.mutex.unlock(t.io);
        // The cores' page caches first; what is left is the swap store (its
        // key is not out yet: no other member can use it meanwhile).
        const cache = @min(want_ram, @as(u64, cores) * proto.core_cache);
        var swap_bytes = (want_ram - cache) & ~@as(u64, proto.page_size - 1);
        if (swap_bytes != 0) {
            slot.store_mutex.lockUncancelable(t.io);
            slot.store = swap.Store.init(gpa, swap_bytes) catch null;
            if (slot.store == null) swap_bytes = 0;
            slot.store_mutex.unlock(t.io);
        }
        return .{ .lease = slot, .id = slot.id, .key = slot.key, .ram = want_ram, .swap = swap_bytes };
    }

    /// JOIN lease `id` with `key` as `core` (no_core: none).
    pub fn join(t: *Table, m: *Member, id: u32, key: u64, core: u16) error{NoLease}!*Lease {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        const l = for (&t.slots) |*l| {
            if (l.active and !l.ended and l.id == id and l.key == key) break l;
        } else return error.NoLease;
        if (core != no_core) {
            if (core >= l.cores or l.claimed & bit(core) != 0) return error.NoLease;
            l.claimed |= bit(core);
            m.claimed |= bit(core);
        }
        l.sessions += 1;
        m.next_member = l.members;
        l.members = m;
        m.lease = l;
        return l;
    }

    /// The member's first RUN on `core` of its lease: false if another
    /// member runs it.
    pub fn claim(t: *Table, m: *Member, core: u16) bool {
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        if (m.claimed & bit(core) != 0) return true;
        const l = m.lease orelse return false;
        if (l.claimed & bit(core) != 0) return false;
        l.claimed |= bit(core);
        m.claimed |= bit(core);
        return true;
    }

    pub const Left = struct { id: u32, ended: bool, others: u32, free: Free };

    /// Ends `m`'s part in its lease, and the lease with its owner or its
    /// last member. Null if it had none.
    pub fn leave(t: *Table, m: *Member) ?Left {
        const l = m.lease orelse return null;
        t.mutex.lockUncancelable(t.io);
        defer t.mutex.unlock(t.io);
        var p = &l.members;
        while (p.*) |x| : (p = &x.next_member) if (x == m) {
            p.* = m.next_member;
            break;
        };
        l.claimed &= ~m.claimed;
        m.claimed = 0;
        m.lease = null;
        l.sessions -= 1;
        l.traffic.merge(&m.traffic);
        m.mergeCores(&l.core_stats);
        const ending = !l.ended and (m.owner or l.sessions == 0);
        if (ending) {
            l.ended = true;
            l.store_mutex.lockUncancelable(t.io);
            if (l.store) |*st| st.deinit();
            l.store = null;
            l.store_mutex.unlock(t.io);
            var it = l.members;
            while (it) |x| : (it = x.next_member) x.conn.shutdown();
        }
        if (l.sessions == 0) l.active = false;
        return .{ .id = l.id, .ended = ending, .others = l.sessions, .free = t.freeLocked() };
    }
};

fn bit(core: u16) u32 {
    return @as(u32, 1) << @intCast(core);
}

fn randomKey(io: std.Io) u64 {
    var b: [8]u8 = undefined;
    io.random(&b);
    return std.mem.readInt(u64, &b, .little);
}
