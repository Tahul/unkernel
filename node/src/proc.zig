// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! EXEC streams (node/PROTOCOL.md, Remote execution): a program of this
//! machine, run natively in its sandbox (sandbox.zig).
//!
//! Threads: the session's thread feeds the stream's DATA and its end
//! (`feed`, `hangup`; never blocking); the stream's own thread (`run`) parses
//! the request, starts the program and pumps its stdio, signals and exit.
//! `mutex` guards only what the two share (inbox, overflow, hup).

const std = @import("std");
const linux = std.os.linux;
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const sandbox = @import("sandbox.zig");
const Child = sandbox.Child;
const sys = @import("sys.zig").sys;

/// Client bytes a process may leave unread: the protocol has no flow control.
const max_unread = 64 << 20;
const max_request = 1 << 20;
/// From SIGHUP to SIGKILL when the stream closes.
const hangup_grace_ns = 5 * std.time.ns_per_s;
const chunk = 64 << 10;

const In = enum(u8) { stdin = 1, eof = 2, signal = 3, resize = 4, _ };
const Out = enum(u8) { stdout = 1, stderr = 2, exit = 3, err = 4 };

/// The request that starts an EXEC stream.
const Request = struct {
    argv: []const []const u8,
    env: std.json.ArrayHashMap([]const u8) = .{},
    cwd: []const u8 = sandbox.tree,
    tty: bool = false,
    cols: u16 = 80,
    rows: u16 = 24,
};

pub const Proc = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    sink: exec.Sink,
    chan: u16,
    /// An eventfd: client bytes or the hangup.
    wake: linux.fd_t,
    /// Held around inbox, overflow and hup.
    mutex: std.Io.Mutex = .init,
    inbox: std.ArrayList(u8) = .empty,
    overflow: bool = false,
    hup: bool = false,

    pub fn create(gpa: std.mem.Allocator, io: std.Io, sink: exec.Sink, chan: u16) !*Proc {
        const fd = try sys(linux.eventfd(0, linux.EFD.CLOEXEC | linux.EFD.NONBLOCK));
        const p = gpa.create(Proc) catch |e| {
            _ = linux.close(@intCast(fd));
            return e;
        };
        p.* = .{ .gpa = gpa, .io = io, .sink = sink, .chan = chan, .wake = @intCast(fd) };
        return p;
    }

    pub fn destroy(p: *Proc) void {
        _ = linux.close(p.wake);
        p.inbox.deinit(p.gpa);
        p.gpa.destroy(p);
    }

    /// The stream's DATA (any thread; never blocks).
    pub fn feed(p: *Proc, bytes: []const u8) void {
        p.mutex.lockUncancelable(p.io);
        if (p.inbox.items.len + bytes.len > max_unread) {
            p.overflow = true;
        } else p.inbox.appendSlice(p.gpa, bytes) catch {
            p.overflow = true;
        };
        p.mutex.unlock(p.io);
        p.poke();
    }

    /// The stream closed: SIGHUP to the process group, SIGKILL 5 s later.
    pub fn hangup(p: *Proc) void {
        p.mutex.lockUncancelable(p.io);
        p.hup = true;
        p.mutex.unlock(p.io);
        p.poke();
    }

    fn poke(p: *Proc) void {
        const one: u64 = 1;
        _ = linux.write(p.wake, std.mem.asBytes(&one), 8);
    }

    /// The stream's whole life, on its own thread: the request, the program,
    /// its exit, CLOSE.
    pub fn run(p: *Proc) void {
        var st: State = .{ .p = p };
        defer st.deinit();
        defer p.sendClose();
        var arena_state = std.heap.ArenaAllocator.init(p.gpa);
        defer arena_state.deinit();
        const req = st.request(arena_state.allocator()) catch |e| return p.sendErr(switch (e) {
            error.Closed => return,
            error.TooLong => "the request is longer than 1 MiB",
            error.BadRequest => "bad request: argv (a command, no NUL, no '=' in its name), env (names without '=' or NUL), cwd, tty, cols, rows",
            else => "bad request: not JSON",
        });
        const cmd = sandbox.command(arena_state.allocator(), .{ .argv = req.argv, .env = &req.env, .cwd = req.cwd }) catch return p.sendErr("cannot start the process");
        var child = Child.spawn(cmd, if (req.tty) .{ .cols = req.cols, .rows = req.rows } else null) catch |e| return p.sendErr(switch (e) {
            error.ExecFailed => "cannot run bubblewrap",
            else => "cannot start the process",
        });
        defer child.close();
        st.pump(&child);
    }

    fn sendClose(p: *Proc) void {
        const f = [4]u8{ @intFromEnum(proto.Type.close), 0, @truncate(p.chan), @truncate(p.chan >> 8) };
        p.sink.send(p.sink.ctx, &f) catch {};
    }

    /// One message in a DATA frame; `frame` holds the payload at [9..].
    fn sendMsg(p: *Proc, frame: []u8, t: Out, n: usize) void {
        frame[0..4].* = .{ @intFromEnum(proto.Type.data), 0, @truncate(p.chan), @truncate(p.chan >> 8) };
        frame[4] = @intFromEnum(t);
        std.mem.writeInt(u32, frame[5..9], @intCast(n), .little);
        p.sink.send(p.sink.ctx, frame[0 .. 9 + n]) catch {};
    }

    fn sendErr(p: *Proc, msg: []const u8) void {
        var f: [9 + 256]u8 = undefined;
        const n = @min(msg.len, 256);
        @memcpy(f[9..][0..n], msg[0..n]);
        p.sendMsg(&f, .err, n);
    }
};

/// The thread's side: client bytes not yet parsed, stdin not yet written.
const State = struct {
    p: *Proc,
    rx: std.ArrayList(u8) = .empty,
    stdin: std.ArrayList(u8) = .empty,
    stdin_eof: bool = false,
    hup: bool = false,
    overflow: bool = false,

    fn deinit(st: *State) void {
        st.rx.deinit(st.p.gpa);
        st.stdin.deinit(st.p.gpa);
    }

    /// Moves what the session thread fed into rx.
    fn drain(st: *State) void {
        const p = st.p;
        var c: u64 = 0;
        _ = linux.read(p.wake, std.mem.asBytes(&c), 8);
        p.mutex.lockUncancelable(p.io);
        defer p.mutex.unlock(p.io);
        st.rx.appendSlice(p.gpa, p.inbox.items) catch {
            st.overflow = true;
        };
        p.inbox.clearRetainingCapacity();
        st.hup = st.hup or p.hup;
        st.overflow = st.overflow or p.overflow;
    }

    fn request(st: *State, a: std.mem.Allocator) !Request {
        while (true) {
            st.drain();
            if (st.hup or st.overflow) return error.Closed;
            if (st.rx.items.len >= 4) {
                const n = std.mem.readInt(u32, st.rx.items[0..4], .little);
                if (n > max_request) return error.TooLong;
                if (st.rx.items.len >= 4 + n) {
                    const req = try std.json.parseFromSliceLeaky(Request, a, st.rx.items[4..][0..n], .{ .ignore_unknown_fields = true, .allocate = .alloc_always });
                    consume(&st.rx, 4 + n);
                    try check(req);
                    return req;
                }
            }
            var pfd = [1]linux.pollfd{.{ .fd = st.p.wake, .events = linux.POLL.IN, .revents = 0 }};
            _ = linux.poll(&pfd, 1, -1);
        }
    }

    /// The process's life: client messages in, output out, until it exited
    /// and its output ended.
    fn pump(st: *State, c: *Child) void {
        const p = st.p;
        var frame: [9 + chunk]u8 = undefined;
        var kill_at: ?i96 = null;
        var killed = false;
        var hup_sent = false;
        var failed = false;
        var status: ?u32 = null;
        var stdin_at: usize = 0;
        var eof_sent = false;
        // What came with the request (stdin, EOF, a signal) is in rx already and
        // its wake was taken: parse it now, or the first poll waits for nothing.
        st.parse(c);
        while (status == null or c.out >= 0 or c.err >= 0) {
            var pfd: [5]linux.pollfd = undefined;
            var n: usize = 0;
            const want_in = c.in >= 0 and (stdin_at < st.stdin.items.len or (st.stdin_eof and !eof_sent));
            const add = struct {
                fn f(set: *[5]linux.pollfd, k: *usize, fd: linux.fd_t, events: i16, on: bool) ?usize {
                    if (!on) return null;
                    set[k.*] = .{ .fd = fd, .events = events, .revents = 0 };
                    k.* += 1;
                    return k.* - 1;
                }
            }.f;
            _ = add(&pfd, &n, p.wake, linux.POLL.IN, true);
            const out_i = add(&pfd, &n, c.out, linux.POLL.IN, c.out >= 0);
            const err_i = add(&pfd, &n, c.err, linux.POLL.IN, c.err >= 0);
            // A pty's master twice: for its output and for room for stdin.
            const in_i = add(&pfd, &n, c.in, linux.POLL.OUT, want_in);
            const pid_i = add(&pfd, &n, c.pidfd, linux.POLL.IN, status == null);
            var timeout: i32 = -1;
            if (kill_at) |t| if (!killed) {
                const left = t - std.Io.Clock.awake.now(p.io).toNanoseconds();
                timeout = @intCast(std.math.clamp(@divTrunc(left, std.time.ns_per_ms) + 1, 0, 10_000));
            };
            _ = linux.poll(&pfd, n, timeout);

            st.drain();
            st.parse(c);
            if (st.overflow or st.stdin.items.len - stdin_at > max_unread) {
                if (!failed) p.sendErr("more than 64 MiB of client data unread");
                failed = true;
                st.overflow = false;
                st.stdin.clearRetainingCapacity();
                stdin_at = 0;
                c.signal(.KILL);
                killed = true;
            }
            if (st.hup and !hup_sent) {
                hup_sent = true;
                c.signal(.HUP);
                kill_at = std.Io.Clock.awake.now(p.io).toNanoseconds() + hangup_grace_ns;
            }
            if (kill_at) |t| if (!killed and std.Io.Clock.awake.now(p.io).toNanoseconds() >= t) {
                c.signal(.KILL);
                killed = true;
            };

            if (out_i) |i| if (pfd[i].revents != 0) st.output(c, &c.out, .stdout, &frame, failed);
            if (err_i) |i| if (pfd[i].revents != 0) st.output(c, &c.err, .stderr, &frame, failed);
            // stdin: what is queued, then EOF (a pty's EOF character).
            if (in_i) |i| if (c.in >= 0 and pfd[i].revents != 0) {
                if (stdin_at < st.stdin.items.len) {
                    const rc = linux.write(c.in, st.stdin.items[stdin_at..].ptr, st.stdin.items.len - stdin_at);
                    switch (linux.errno(rc)) {
                        .SUCCESS => stdin_at += rc,
                        .AGAIN, .INTR => {},
                        else => {
                            // The program closed its stdin: drop the rest.
                            st.stdin.clearRetainingCapacity();
                            stdin_at = 0;
                            c.closeIn();
                        },
                    }
                    if (stdin_at == st.stdin.items.len) {
                        st.stdin.clearRetainingCapacity();
                        stdin_at = 0;
                    }
                } else if (st.stdin_eof and !eof_sent) {
                    eof_sent = true;
                    if (c.tty) _ = linux.write(c.in, "\x04", 1) else c.closeIn();
                }
            };
            if (pid_i) |i| if (pfd[i].revents != 0) {
                var s: u32 = 0;
                if (linux.errno(linux.waitpid(c.pid, &s, 0)) == .SUCCESS) {
                    status = s;
                    c.pid = 0;
                }
            };
        }
        if (failed) return;
        const s = status.?;
        // bwrap exits 128+N when its program died of signal N, as a shell reports it.
        const code = linux.W.EXITSTATUS(s);
        frame[9..11].* = if (linux.W.IFSIGNALED(s))
            .{ 1, @truncate(@intFromEnum(linux.W.TERMSIG(s))) }
        else if (code > 128 and code <= 128 + 64)
            .{ 1, code - 128 }
        else
            .{ 0, code };
        p.sendMsg(&frame, .exit, 2);
    }

    /// Client messages from rx: stdin, EOF, signals, resizes.
    fn parse(st: *State, c: *Child) void {
        var at: usize = 0;
        defer consume(&st.rx, at);
        const b = st.rx.items;
        while (b.len - at >= 5) {
            const n = std.mem.readInt(u32, b[at + 1 ..][0..4], .little);
            if (n > max_unread) {
                st.overflow = true;
                return;
            }
            if (b.len - at < 5 + n) return;
            const body = b[at + 5 ..][0..n];
            switch (@as(In, @enumFromInt(b[at]))) {
                .stdin => if (!st.stdin_eof) st.stdin.appendSlice(st.p.gpa, body) catch {
                    st.overflow = true;
                },
                .eof => st.stdin_eof = true,
                .signal => if (n == 1 and body[0] >= 1 and body[0] <= 64) c.signal(@enumFromInt(body[0])),
                .resize => if (n == 4) c.resize(std.mem.readInt(u16, body[0..2], .little), std.mem.readInt(u16, body[2..4], .little)),
                _ => {},
            }
            at += 5 + n;
        }
    }

    /// Reads what `fd` has and sends it; closes it at its end (a pty's
    /// master reads EIO once the last process holding it is gone).
    fn output(st: *State, c: *Child, fd: *linux.fd_t, t: Out, frame: *[9 + chunk]u8, failed: bool) void {
        const rc = linux.read(fd.*, frame[9..].ptr, chunk);
        switch (linux.errno(rc)) {
            .SUCCESS => if (rc != 0) {
                if (!failed) st.p.sendMsg(frame, t, rc);
                return;
            },
            .AGAIN, .INTR => return,
            else => {},
        }
        if (c.tty) c.in = -1;
        _ = linux.close(fd.*);
        fd.* = -1;
    }
};

fn consume(list: *std.ArrayList(u8), n: usize) void {
    if (n == 0) return;
    const rest = list.items.len - n;
    std.mem.copyForwards(u8, list.items[0..rest], list.items[n..]);
    list.shrinkRetainingCapacity(rest);
}

fn check(req: Request) !void {
    if (req.argv.len == 0 or std.mem.indexOfScalar(u8, req.argv[0], '=') != null) return error.BadRequest;
    for (req.argv) |a| if (std.mem.indexOfScalar(u8, a, 0) != null) return error.BadRequest;
    var it = req.env.map.iterator();
    while (it.next()) |e| {
        const k = e.key_ptr.*;
        if (k.len == 0 or std.mem.indexOfAny(u8, k, "=\x00") != null or std.mem.indexOfScalar(u8, e.value_ptr.*, 0) != null) return error.BadRequest;
    }
    if (req.cols == 0 or req.rows == 0) return error.BadRequest;
}


test "client messages and requests from random bytes: parsed or refused, never a crash" {
    const gpa = std.testing.allocator;
    const nowhere: exec.Sink = .{ .ctx = undefined, .send = struct {
        fn f(_: *anyopaque, _: []const u8) anyerror!void {}
    }.f };
    const p = try Proc.create(gpa, std.testing.io, nowhere, 0x100);
    defer p.destroy();
    var st: State = .{ .p = p };
    defer st.deinit();
    var child: Child = .{};
    var rng = std.Random.DefaultPrng.init(5);
    const r = rng.random();
    var buf: [256]u8 = undefined;
    for (0..20000) |_| {
        const n = r.uintLessThan(usize, buf.len);
        r.bytes(buf[0..n]);
        // Small lengths, so that whole messages occur.
        if (n >= 5) std.mem.writeInt(u32, buf[1..5], r.uintLessThan(u32, 8), .little);
        if (n >= 1) buf[0] = r.uintLessThan(u8, 6);
        try st.rx.appendSlice(gpa, buf[0..n]);
        st.parse(&child);
        try std.testing.expect(st.rx.items.len <= n);
        st.rx.clearRetainingCapacity();
        st.stdin.clearRetainingCapacity();
        st.overflow = false;
    }
    const good = "{\"argv\":[\"make\",\"-j8\"],\"env\":{\"PATH\":\"/usr/bin\"},\"cwd\":\"/kw/src\",\"tty\":true,\"cols\":80,\"rows\":24}";
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    for (0..5000) |_| {
        _ = arena_state.reset(.retain_capacity);
        @memcpy(buf[0..good.len], good);
        for (0..r.uintLessThan(usize, 4)) |_| buf[r.uintLessThan(usize, good.len)] = r.int(u8);
        const req = std.json.parseFromSliceLeaky(Request, arena_state.allocator(), buf[0..good.len], .{ .ignore_unknown_fields = true, .allocate = .alloc_always }) catch continue;
        check(req) catch continue;
        try std.testing.expect(req.argv.len != 0 and req.cols != 0 and req.rows != 0);
    }
}
