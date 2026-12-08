// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! GPU and SERVICE streams (node/PROTOCOL.md): a stream's bytes relayed
//! between its channel and a local socket, `tcp:HOST:PORT` or `unix:PATH`
//! (gpu_vk, gpu_gl, gpu_smi, gpu_frames, services).
//!
//! Threads: the session's thread hands over the client's bytes (`feed`,
//! `closeWrite`, `hangup`) and never blocks: `feed` writes what the target
//! takes at once and queues the rest. The protocol has no flow control: a
//! target that leaves `max_queued` bytes unread loses its stream, rather
//! than stalling the session's other streams and remote CPUs. The
//! relay's own thread (`run`) connects, abortably and within
//! `connect_timeout_ms` (an unused address of a service network takes
//! minutes to fail), answers OPENED or ERROR, then sends the target's bytes
//! as DATA as they come and writes the queue, until the target closes or
//! the hangup; then CLOSE. `mutex` guards the queue, the flags and `fd`'s
//! writes; `fd` is closed only after `done` is set under it.

const std = @import("std");
const os = @import("os.zig");
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const config = @import("config.zig");
const transport = @import("transport.zig");
const sys = @import("sys.zig").sys;
const log = @import("log.zig").log;

pub const connect_timeout_ms = 10_000;
/// Client bytes a target may leave unread (as an EXEC program may).
pub const max_queued = 64 << 20;
const chunk = 64 << 10;

pub const Relay = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    sink: exec.Sink,
    chan: u16,
    /// Owned: "tcp:HOST:PORT", "HOST:PORT" or "unix:PATH".
    target: []u8,
    /// A SERVICE stream (its ERROR says so).
    service: bool,
    /// Queued bytes, a half-close or the hangup.
    wake: os.Wake,
    mutex: std.Io.Mutex = .init,
    /// The target's socket once connected (-1 before).
    fd: os.fd_t = -1,
    /// Client bytes not yet written: queue.items[at..].
    queue: std.ArrayList(u8) = .empty,
    at: usize = 0,
    /// The client's CLOSE: the target reads EOF once the queue is written.
    shut_wr: bool = false,
    hup: bool = false,
    /// The relay's thread is leaving: feed drops what comes.
    done: bool = false,

    pub fn create(gpa: std.mem.Allocator, io: std.Io, sink: exec.Sink, chan: u16, target: []const u8, service: bool) !*Relay {
        const wake = try os.Wake.init(false);
        errdefer wake.deinit();
        const owned = try gpa.dupe(u8, target);
        errdefer gpa.free(owned);
        const r = try gpa.create(Relay);
        r.* = .{ .gpa = gpa, .io = io, .sink = sink, .chan = chan, .target = owned, .service = service, .wake = wake };
        return r;
    }

    /// After `run` returned (or if it never ran).
    pub fn destroy(r: *Relay) void {
        r.wake.deinit();
        r.queue.deinit(r.gpa);
        r.gpa.free(r.target);
        r.gpa.destroy(r);
    }

    /// Client bytes for the target (the session's thread).
    pub fn feed(r: *Relay, bytes: []const u8) void {
        var rest = bytes;
        r.mutex.lockUncancelable(r.io);
        defer r.mutex.unlock(r.io);
        if (r.done or r.hup or r.shut_wr) return;
        if (r.fd >= 0 and r.pending() == 0) {
            const rc = os.write(r.fd, rest.ptr, rest.len);
            if (os.errno(rc) == .SUCCESS) rest = rest[rc..];
            // Other errors: the relay's thread reads them as the end.
        }
        if (rest.len == 0) return;
        if (r.pending() + rest.len > max_queued) {
            log("stream 0x{x}: {s} left {d} MiB unread: closed", .{ r.chan, r.target, max_queued >> 20 });
            r.hup = true;
        } else r.queue.appendSlice(r.gpa, rest) catch {
            r.hup = true;
        };
        r.poke();
    }

    /// The client's CLOSE: a half-close, the target may still answer.
    pub fn closeWrite(r: *Relay) void {
        r.mutex.lockUncancelable(r.io);
        r.shut_wr = true;
        r.mutex.unlock(r.io);
        r.poke();
    }

    /// The session ends: the relay's thread leaves at once.
    pub fn hangup(r: *Relay) void {
        r.mutex.lockUncancelable(r.io);
        r.hup = true;
        r.mutex.unlock(r.io);
        r.poke();
    }

    fn pending(r: *const Relay) usize {
        return r.queue.items.len - r.at;
    }

    fn poke(r: *Relay) void {
        r.wake.poke();
    }

    fn sendHeader(r: *Relay, t: proto.Type) void {
        const f = [4]u8{ @intFromEnum(t), 0, @truncate(r.chan), @truncate(r.chan >> 8) };
        r.sink.send(r.sink.ctx, &f) catch {};
    }

    fn sendError(r: *Relay, msg: []const u8) void {
        var b: proto.Builder = .{ .gpa = r.gpa };
        defer b.deinit();
        b.errorFrame(.unavailable, r.chan, msg) catch return;
        r.sink.send(r.sink.ctx, b.list.items) catch {};
    }

    /// The stream's whole life, on its own thread.
    pub fn run(r: *Relay) void {
        const fd = r.connect() catch |e| {
            r.finish();
            if (e == error.HungUp) return;
            return r.sendError(if (e == error.BadAddress) "bad address" else if (r.service) "the service is not running" else "the GPU renderer is not running");
        };
        r.mutex.lockUncancelable(r.io);
        r.fd = fd;
        r.mutex.unlock(r.io);
        // OPENED before the relay's first DATA; the client sends none before it.
        r.sendHeader(.opened);
        r.pump();
        r.sendHeader(.close);
        r.finish();
        _ = os.close(fd);
    }

    fn finish(r: *Relay) void {
        r.mutex.lockUncancelable(r.io);
        r.done = true;
        r.mutex.unlock(r.io);
    }

    fn connect(r: *Relay) !os.fd_t {
        var sa: Sockaddr = try .parse(r.target);
        const fd: os.fd_t = @intCast(try sys(os.socket(sa.family(), os.SOCK.STREAM | os.SOCK.NONBLOCK | os.SOCK.CLOEXEC, 0)));
        errdefer _ = os.close(fd);
        const rc = os.connect(fd, sa.ptr(), sa.len);
        switch (os.errno(rc)) {
            .SUCCESS => {},
            .INPROGRESS => {
                var pfd = [2]os.pollfd{ .{ .fd = fd, .events = os.POLL.OUT, .revents = 0 }, .{ .fd = r.wake.rd, .events = os.POLL.IN, .revents = 0 } };
                const deadline = std.Io.Clock.awake.now(r.io).toNanoseconds() + connect_timeout_ms * std.time.ns_per_ms;
                while (pfd[0].revents == 0) {
                    const left = deadline - std.Io.Clock.awake.now(r.io).toNanoseconds();
                    if (left <= 0) return error.Timeout;
                    _ = os.poll(&pfd, 2, @intCast(@divTrunc(left, std.time.ns_per_ms) + 1));
                    if (pfd[1].revents != 0) {
                        r.mutex.lockUncancelable(r.io);
                        const hup = r.hup;
                        r.mutex.unlock(r.io);
                        if (hup) return error.HungUp;
                        r.drainWake();
                        pfd[1].revents = 0;
                    }
                }
                var err: c_int = 0;
                var len: os.socklen_t = @sizeOf(c_int);
                _ = os.getsockopt(fd, os.SOL.SOCKET, os.SO.ERROR, std.mem.asBytes(&err), &len);
                if (err != 0) return error.ConnectionRefused;
            },
            else => return error.ConnectionRefused,
        }
        if (sa.family() != os.AF.UNIX) transport.setNoDelay(fd);
        return fd;
    }

    fn drainWake(r: *Relay) void {
        r.wake.drain();
    }

    /// Target -> client as it comes; the queue -> target as the target takes it.
    fn pump(r: *Relay) void {
        var frame: [4 + chunk]u8 = undefined;
        frame[0..4].* = .{ @intFromEnum(proto.Type.data), 0, @truncate(r.chan), @truncate(r.chan >> 8) };
        var shut_done = false;
        while (true) {
            r.mutex.lockUncancelable(r.io);
            const hup = r.hup;
            const want_out = r.pending() != 0;
            const shut_now = r.shut_wr and !want_out and !shut_done;
            r.mutex.unlock(r.io);
            if (hup) return;
            if (shut_now) {
                _ = os.shutdown(r.fd, os.SHUT.WR);
                shut_done = true;
            }
            var pfd = [2]os.pollfd{
                .{ .fd = r.fd, .events = os.POLL.IN | @as(i16, if (want_out) os.POLL.OUT else 0), .revents = 0 },
                .{ .fd = r.wake.rd, .events = os.POLL.IN, .revents = 0 },
            };
            _ = os.poll(&pfd, 2, -1);
            if (pfd[1].revents != 0) r.drainWake();
            const ev = pfd[0].revents;
            if (ev & os.POLL.OUT != 0) r.writeQueue();
            if (ev & (os.POLL.IN | os.POLL.HUP | os.POLL.ERR) != 0) {
                const rc = os.read(r.fd, frame[4..].ptr, chunk);
                switch (os.errno(rc)) {
                    .SUCCESS => if (rc == 0) return,
                    .AGAIN, .INTR => continue,
                    else => return,
                }
                r.sink.send(r.sink.ctx, frame[0 .. 4 + rc]) catch return;
            }
        }
    }

    fn writeQueue(r: *Relay) void {
        r.mutex.lockUncancelable(r.io);
        defer r.mutex.unlock(r.io);
        const rest = r.queue.items[r.at..];
        const rc = os.write(r.fd, rest.ptr, rest.len);
        switch (os.errno(rc)) {
            .SUCCESS => r.at += rc,
            .AGAIN, .INTR => return,
            // The target is gone: its read side says so next.
            else => r.at = r.queue.items.len,
        }
        if (r.at == r.queue.items.len) {
            // A burst's buffer is not kept for the stream's life.
            if (r.queue.capacity > 4 * chunk) r.queue.clearAndFree(r.gpa) else r.queue.clearRetainingCapacity();
            r.at = 0;
        } else if (r.at >= 16 * chunk) {
            // What is written goes, so that a target always a little behind
            // does not grow the buffer without end.
            const left = r.queue.items.len - r.at;
            std.mem.copyForwards(u8, r.queue.items[0..left], r.queue.items[r.at..]);
            r.queue.shrinkRetainingCapacity(left);
            r.at = 0;
        }
    }
};

/// A target's socket address.
const Sockaddr = struct {
    storage: os.sockaddr.storage = undefined,
    len: os.socklen_t = 0,

    fn parse(target: []const u8) !Sockaddr {
        var s: Sockaddr = .{};
        if (std.mem.startsWith(u8, target, "unix:")) {
            const path = target[5..];
            var un: os.sockaddr.un = .{ .path = @splat(0) };
            if (path.len == 0 or path.len >= un.path.len) return error.BadAddress;
            @memcpy(un.path[0..path.len], path);
            s.set(&un);
            return s;
        }
        const hp = config.splitHostPort(target) orelse return error.BadAddress;
        const ip = std.Io.net.IpAddress.parse(hp.host, hp.port) catch return error.BadAddress;
        switch (ip) {
            .ip4 => |a| s.set(&os.sockaddr.in{ .port = std.mem.nativeToBig(u16, a.port), .addr = @bitCast(a.bytes) }),
            .ip6 => |a| s.set(&os.sockaddr.in6{ .port = std.mem.nativeToBig(u16, a.port), .flowinfo = a.flow, .addr = a.bytes, .scope_id = a.interface.index }),
        }
        return s;
    }

    fn set(s: *Sockaddr, sa: anytype) void {
        const bytes = std.mem.asBytes(sa);
        @memcpy(std.mem.asBytes(&s.storage)[0..bytes.len], bytes);
        s.len = bytes.len;
    }

    fn family(s: *const Sockaddr) u32 {
        return s.storage.family;
    }

    fn ptr(s: *const Sockaddr) *const os.sockaddr {
        return @ptrCast(&s.storage);
    }
};

test "socket addresses of targets" {
    const v4 = try Sockaddr.parse("tcp:127.0.0.1:7443");
    try std.testing.expectEqual(os.AF.INET, v4.family());
    try std.testing.expectEqual(@sizeOf(os.sockaddr.in), v4.len);
    const in: *const os.sockaddr.in = @ptrCast(@alignCast(&v4.storage));
    try std.testing.expectEqual(std.mem.nativeToBig(u16, 7443), in.port);
    try std.testing.expectEqual([4]u8{ 127, 0, 0, 1 }, @as([4]u8, @bitCast(in.addr)));
    try std.testing.expectEqual(os.AF.INET6, (try Sockaddr.parse("[::1]:80")).family());
    try std.testing.expectEqual(os.AF.UNIX, (try Sockaddr.parse("unix:/run/x.sock")).family());
    for ([_][]const u8{ "unix:", "tcp:localhost:80", "tcp:1.2.3.4", "tcp:1.2.3.4:99999", "" }) |t|
        try std.testing.expectError(error.BadAddress, Sockaddr.parse(t));
    const long: [200]u8 = @splat('a');
    try std.testing.expectError(error.BadAddress, Sockaddr.parse("unix:" ++ long));
}

/// A sink that keeps every frame (tests).
const Capture = struct {
    mutex: std.Io.Mutex = .init,
    frames: std.ArrayList([]u8) = .empty,

    fn send(ctx: *anyopaque, frame: []const u8) anyerror!void {
        const c: *Capture = @ptrCast(@alignCast(ctx));
        c.mutex.lockUncancelable(std.testing.io);
        defer c.mutex.unlock(std.testing.io);
        try c.frames.append(std.testing.allocator, try std.testing.allocator.dupe(u8, frame));
    }
    fn deinit(c: *Capture) void {
        for (c.frames.items) |f| std.testing.allocator.free(f);
        c.frames.deinit(std.testing.allocator);
    }
    fn sink(c: *Capture) exec.Sink {
        return .{ .ctx = c, .send = send };
    }
};

test "a hangup ends a connect that hangs at once" {
    var cap: Capture = .{};
    defer cap.deinit();
    // TEST-NET-1: nothing answers (or no route: then it fails at once).
    const r = try Relay.create(std.testing.allocator, std.testing.io, cap.sink(), 0x100, "tcp:192.0.2.1:80", true);
    defer r.destroy();
    const t = try std.Thread.spawn(.{}, Relay.run, .{r});
    std.Io.sleep(std.testing.io, .fromMilliseconds(50), .awake) catch {};
    const t0 = std.Io.Clock.awake.now(std.testing.io);
    r.hangup();
    t.join();
    try std.testing.expect(t0.durationTo(std.Io.Clock.awake.now(std.testing.io)).toNanoseconds() < std.time.ns_per_s);
    // No OPENED; an ERROR only if the connect failed by itself first.
    for (cap.frames.items) |f| try std.testing.expect(f[0] == @intFromEnum(proto.Type.err));
}

test "bytes both ways through a unix socket, fed before the connect ends; CLOSE at the target's end" {
    const gpa = std.testing.allocator;
    var path_buf: [64]u8 = undefined;
    const path = try std.fmt.bufPrintZ(&path_buf, "/tmp/kwnode-relay-test-{d}.sock", .{os.getpid()});
    const target = try std.fmt.allocPrint(gpa, "unix:{s}", .{path});
    defer gpa.free(target);
    const sa: Sockaddr = try .parse(target);
    _ = os.unlink(path);
    defer _ = os.unlink(path);
    const lfd: os.fd_t = @intCast(try sys(os.socket(os.AF.UNIX, os.SOCK.STREAM | os.SOCK.CLOEXEC, 0)));
    defer _ = os.close(lfd);
    _ = try sys(os.bind(lfd, sa.ptr(), sa.len));
    _ = try sys(os.listen(lfd, 1));
    var cap: Capture = .{};
    defer cap.deinit();
    const r = try Relay.create(gpa, std.testing.io, cap.sink(), 0x101, target, false);
    defer r.destroy();
    // Queued: no socket yet.
    r.feed("hello ");
    const t = try std.Thread.spawn(.{}, Relay.run, .{r});
    const cfd: os.fd_t = @intCast(try sys(os.accept(lfd, null, null)));
    r.feed("world");
    r.closeWrite();
    var got: [64]u8 = undefined;
    var n: usize = 0;
    while (true) {
        const rc = os.read(cfd, got[n..].ptr, got.len - n);
        if (rc == 0 or os.errno(rc) != .SUCCESS) break;
        n += rc;
    }
    try std.testing.expectEqualStrings("hello world", got[0..n]);
    _ = os.write(cfd, "back", 4);
    _ = os.close(cfd);
    t.join();
    const f = cap.frames.items;
    try std.testing.expectEqual(3, f.len);
    try std.testing.expectEqual(@intFromEnum(proto.Type.opened), f[0][0]);
    try std.testing.expectEqualStrings("back", f[1][4..]);
    try std.testing.expectEqual(@as(u16, 0x101), std.mem.readInt(u16, f[1][2..4], .little));
    try std.testing.expectEqual(@intFromEnum(proto.Type.close), f[2][0]);
}
