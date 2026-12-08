// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The EXEC sandbox (node/README.md, Remote execution): how a program of
//! this machine is started for a guest. Once, at start, bubblewrap runs as
//! root (Ubuntu's AppArmor refuses user namespaces to others) with an
//! empty environment and builds the sandbox: this machine's /usr and /etc
//! read-only, the shared tree /kw read-write, its own /dev. In it runs the
//! zygote (zygote.zig), which starts each program in a PID and mount
//! namespace of its own (its /proc and /tmp) as `kwuser` (no groups, no
//! capability in any set, the bounding set included, no_new_privs); only
//! then does the guest's environment take effect: nothing the guest sends
//! reaches a process that runs as root (LD_PRELOAD there would be root on
//! this machine).
//!
//! `setup` runs once at start (main thread); `Child.spawn` on an EXEC
//! stream's thread, one request at a time on the zygote's socket.

const std = @import("std");
const linux = std.os.linux;
const sys = @import("sys.zig").sys;
const zygote = @import("zygote.zig");

/// The machine-wide shared tree, the same path on every machine.
pub const tree = "/kw";
pub const user = "kwuser";
pub const bwrap = "/usr/bin/bwrap";

var uid: u32 = 0;
var gid: u32 = 0;
/// bwrap's arguments for /bin, /lib and the like: a symlink into /usr here
/// is one in the sandbox too.
var root_args: std.ArrayList([]const u8) = .empty;
/// bwrap's arguments for the GPU's devices, with `gpu = true`.
var gpu_args: std.ArrayList([]const u8) = .empty;

/// The NOFILE limit programs get: kwnode's own before raiseNofile().
var program_nofile: linux.rlimit = .{ .cur = 1024, .max = 1024 };

/// kwnode's soft NOFILE limit up to its hard one; programs keep the old one (Child.child).
pub fn raiseNofile() void {
    var l: linux.rlimit = undefined;
    if (linux.errno(linux.getrlimit(.NOFILE, &l)) != .SUCCESS) return;
    program_nofile = l;
    l.cur = l.max;
    _ = linux.setrlimit(.NOFILE, &l);
}

/// Checks what EXEC needs on this machine and starts the zygote; with
/// `gpu`, programs see the GPU's devices (/dev/nvidia*, /dev/dri).
pub fn setup(io: std.Io, arena: std.mem.Allocator, gpu: bool) !void {
    if (linux.geteuid() != 0) return error.NotRoot;
    if (linux.access(bwrap, linux.X_OK) != 0) return error.NoBubblewrap;
    if (linux.access(tree, linux.F_OK) != 0) return error.NoSharedTree;
    // (std.process.posixGetUserInfo does not build in Zig 0.16.)
    const passwd = std.Io.Dir.cwd().readFileAlloc(io, "/etc/passwd", arena, .limited(1 << 22)) catch return error.NoKwuser;
    const ids = passwdIds(passwd, user) orelse return error.NoKwuser;
    uid = ids[0];
    gid = ids[1];
    for ([_][:0]const u8{ "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32" }) |p| {
        var buf: [256]u8 = undefined;
        const n = linux.readlink(p, &buf, buf.len);
        if (linux.errno(n) == .SUCCESS) {
            try root_args.appendSlice(arena, &.{ "--symlink", try arena.dupe(u8, buf[0..n]), p });
        } else if (linux.access(p, linux.F_OK) == 0) {
            try root_args.appendSlice(arena, &.{ "--ro-bind", p, p });
        }
    }
    if (gpu) try gpuDevices(io, arena);
    var exe: [std.fs.max_path_bytes]u8 = undefined;
    const n = linux.readlink("/proc/self/exe", &exe, exe.len);
    if (linux.errno(n) != .SUCCESS) return error.NoExe;
    zy.cmd = try zygoteCommand(arena, exe[0..n]);
    zy.io = io;
    try zy.start();
}

fn gpuDevices(io: std.Io, arena: std.mem.Allocator) !void {
    var dev = try std.Io.Dir.cwd().openDir(io, "/dev", .{ .iterate = true });
    defer dev.close(io);
    var it = dev.iterate();
    while (try it.next(io)) |e| {
        if (!std.mem.startsWith(u8, e.name, "nvidia") or e.kind != .character_device) continue;
        const p = try std.fmt.allocPrint(arena, "/dev/{s}", .{e.name});
        try gpu_args.appendSlice(arena, &.{ "--dev-bind-try", p, p });
    }
    try gpu_args.appendSlice(arena, &.{ "--dev-bind-try", "/dev/dri", "/dev/dri" });
}

/// kwuser's uid and gid; null if there is no such user.
pub fn kwuserIds(io: std.Io, arena: std.mem.Allocator) ?[2]u32 {
    const passwd = std.Io.Dir.cwd().readFileAlloc(io, "/etc/passwd", arena, .limited(1 << 22)) catch return null;
    return passwdIds(passwd, user);
}

/// `name`'s uid and gid in /etc/passwd's text; null if absent or root's.
fn passwdIds(passwd: []const u8, name: []const u8) ?[2]u32 {
    var lines = std.mem.splitScalar(u8, passwd, '\n');
    while (lines.next()) |line| {
        var f = std.mem.splitScalar(u8, line, ':');
        if (!std.mem.eql(u8, f.first(), name)) continue;
        _ = f.next();
        const u = std.fmt.parseInt(u32, f.next() orelse "", 10) catch return null;
        const g = std.fmt.parseInt(u32, f.next() orelse "", 10) catch return null;
        return if (u == 0 or g == 0) null else .{ u, g };
    }
    return null;
}

/// `cwd` if it is under the shared tree, else the tree itself. (A symlink
/// under /kw leads only where the sandbox sees anyway.)
pub fn workDir(cwd: []const u8) []const u8 {
    if (!std.mem.startsWith(u8, cwd, tree)) return tree;
    if (cwd.len != tree.len and cwd[tree.len] != '/') return tree;
    if (std.mem.indexOfScalar(u8, cwd, 0) != null) return tree;
    var it = std.mem.splitScalar(u8, cwd, '/');
    while (it.next()) |part| if (std.mem.eql(u8, part, "..")) return tree;
    return cwd;
}

/// What a program is started with.
pub const Program = struct {
    argv: []const []const u8,
    /// Its whole environment (PWD is set to its working directory).
    env: *const std.json.ArrayHashMap([]const u8),
    cwd: []const u8,
};

/// bwrap's argv and environment (empty) for the zygote, NUL-terminated.
pub const Command = struct {
    argv: [:null]?[*:0]const u8,
    envp: [:null]?[*:0]const u8,
};

fn zygoteCommand(a: std.mem.Allocator, exe: []const u8) !Command {
    var args: std.ArrayList([]const u8) = .empty;
    try args.appendSlice(a, &.{ bwrap, "--unshare-pid", "--ro-bind", "/usr", "/usr" });
    try args.appendSlice(a, root_args.items);
    try args.appendSlice(a, &.{ "--ro-bind", "/etc", "/etc" });
    // Ubuntu's /etc/resolv.conf points into it.
    try args.appendSlice(a, &.{ "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve" });
    try args.appendSlice(a, &.{ "--proc", "/proc", "--dev", "/dev", "--perms", "1777", "--tmpfs", "/tmp", "--bind", tree, tree, "--chdir", tree });
    try args.appendSlice(a, gpu_args.items);
    try args.appendSlice(a, &.{ "--ro-bind", exe, zygote.exe_in_sandbox });
    // Only what the zygote needs (bwrap run as root would keep them all): a
    // PID and mount namespace per program (SYS_ADMIN), the drop to kwuser
    // (SETUID, SETGID, SETPCAP for the bounding set), signals to it (KILL).
    try args.appendSlice(a, &.{ "--cap-drop", "ALL" });
    for ([_][]const u8{ "CAP_SYS_ADMIN", "CAP_SETUID", "CAP_SETGID", "CAP_SETPCAP", "CAP_KILL" }) |c| try args.appendSlice(a, &.{ "--cap-add", c });
    try args.appendSlice(a, &.{ "--", zygote.exe_in_sandbox, zygote.flag });
    for ([_]u64{ uid, gid, program_nofile.cur, program_nofile.max }) |v| try args.append(a, try std.fmt.allocPrint(a, "{d}", .{v}));
    const argv = try a.allocSentinel(?[*:0]const u8, args.items.len, null);
    for (args.items, argv) |x, *d| d.* = try a.dupeZ(u8, x);
    return .{ .argv = argv, .envp = try a.allocSentinel(?[*:0]const u8, 0, null) };
}

/// The zygote: its socket, and the bwrap around it (a child of kwnode's).
const Zygote = struct {
    io: std.Io = undefined,
    cmd: Command = undefined,
    /// Held around a request and its answer, and a restart.
    mutex: std.Io.Mutex = .init,
    sock: linux.fd_t = -1,
    pid: linux.pid_t = 0,
    /// Answers of requests that timed out, still to come (each dropped, its program killed).
    stale: u32 = 0,

    /// Starts bwrap and the zygote in it; the zygote's end of the socket is its fd 3.
    fn start(z: *Zygote) !void {
        var pair: [2]linux.fd_t = undefined;
        _ = try sys(linux.socketpair(linux.AF.UNIX, linux.SOCK.SEQPACKET | linux.SOCK.CLOEXEC, 0, &pair));
        errdefer for (pair) |f| {
            _ = linux.close(f);
        };
        // Room for a whole request (SEQPACKET sends it as one message).
        const size: c_int = zygote.max_msg + (64 << 10);
        for (pair) |f| for ([_]u32{ linux.SO.SNDBUFFORCE, linux.SO.RCVBUFFORCE }) |o| {
            _ = linux.setsockopt(f, linux.SOL.SOCKET, o, std.mem.asBytes(&size), @sizeOf(c_int));
        };
        const rc = linux.fork();
        if (linux.errno(rc) != .SUCCESS) return error.Fork;
        if (rc == 0) {
            const null_fd: linux.fd_t = @intCast(linux.open("/dev/null", .{ .ACCMODE = .RDWR }, 0));
            _ = linux.dup2(null_fd, 0);
            _ = linux.dup2(null_fd, 1);
            _ = linux.dup2(pair[1], 3);
            _ = linux.close_range(4, std.math.maxInt(linux.fd_t), .{ .UNSHARE = false, .CLOEXEC = false });
            _ = linux.execve(bwrap, z.cmd.argv.ptr, z.cmd.envp.ptr);
            linux.exit_group(127);
        }
        _ = linux.close(pair[1]);
        z.sock = pair[0];
        z.pid = @intCast(rc);
    }

    /// The old zygote ended (its socket refused a request): waits for it and starts another.
    fn restart(z: *Zygote) !void {
        if (z.sock >= 0) _ = linux.close(z.sock);
        z.sock = -1;
        if (z.pid > 0) {
            var s: u32 = 0;
            _ = linux.kill(z.pid, .KILL);
            _ = linux.waitpid(z.pid, &s, 0);
            z.pid = 0;
        }
        z.stale = 0;
        try z.start();
    }

    /// A program's X: its pidfd and its status pipe.
    fn request(z: *Zygote, msg: []const u8, fds: []const linux.fd_t) ![2]linux.fd_t {
        z.mutex.lockUncancelable(z.io);
        defer z.mutex.unlock(z.io);
        if (z.sock < 0) try z.restart();
        var tries: u32 = 0;
        while (true) : (tries += 1) {
            if (z.exchange(msg, fds)) |r| return r else |e| switch (e) {
                error.Refused => return error.SpawnFailed,
                // Late, not gone: its answer is dropped when it comes (the zygote's other programs go on).
                error.Timeout => return error.SpawnFailed,
                else => if (tries == 0) z.restart() catch return error.NoSandbox else return error.NoSandbox,
            }
        }
    }

    fn exchange(z: *Zygote, msg: []const u8, fds: []const linux.fd_t) ![2]linux.fd_t {
        try zygote.sendFds(z.sock, msg, fds);
        while (true) {
            // A zygote that does not answer (its sandbox stuck on /kw, say) is not waited for forever.
            var pfd = [1]linux.pollfd{.{ .fd = z.sock, .events = linux.POLL.IN, .revents = 0 }};
            const rc = linux.poll(&pfd, 1, answer_ms);
            if (linux.errno(rc) == .INTR) continue;
            if (rc == 0) {
                z.stale += 1;
                return error.Timeout;
            }
            if (z.stale == 0) break;
            // An answer to a request that timed out: its program is not anyone's.
            var e4: [4]u8 = undefined;
            var got: [4]linux.fd_t = undefined;
            var n: usize = 0;
            const len = try zygote.recvFds(z.sock, &e4, &got, &n);
            if (len == 0) return error.Gone;
            z.stale -= 1;
            if (n >= 1) _ = linux.pidfd_send_signal(got[0], .KILL, null, 0);
            for (got[0..n]) |f| _ = linux.close(f);
        }
        var err: [4]u8 = undefined;
        var got: [4]linux.fd_t = undefined;
        var n: usize = 0;
        const len = try zygote.recvFds(z.sock, &err, &got, &n);
        if (len != 4) {
            for (got[0..n]) |f| _ = linux.close(f);
            return error.Gone;
        }
        if (std.mem.readInt(i32, &err, .little) != 0 or n != 2) {
            for (got[0..n]) |f| _ = linux.close(f);
            return error.Refused;
        }
        return got[0..2].*;
    }
};

var zy: Zygote = .{};
/// How long a program's start may take (the zygote's answer).
const answer_ms = 30_000;

/// A started program: its process group and its stdio's descriptors here.
pub const Child = struct {
    /// The program's init (X): signals for the program go to it.
    pidfd: linux.fd_t = -1,
    /// X's wait status comes here (4 bytes) when the program has exited.
    status: linux.fd_t = -1,
    /// stdout, or a pty's master.
    out: linux.fd_t = -1,
    err: linux.fd_t = -1,
    /// stdin, or the same master.
    in: linux.fd_t = -1,
    tty: bool = false,

    pub const Tty = struct { cols: u16, rows: u16 };

    /// Starts `prog` with pipes, or with a pty of `tty`'s size. NoSandbox:
    /// the zygote is not running and cannot be started again.
    pub fn spawn(a: std.mem.Allocator, prog: Program, tty: ?Tty) !Child {
        var c: Child = .{ .tty = tty != null };
        errdefer c.close();
        // The program's ends, closed here once the zygote has its own copies.
        var ends: [3]linux.fd_t = @splat(-1);
        defer for (ends) |fd| if (fd >= 0) {
            _ = linux.close(fd);
        };
        if (tty) |size| {
            const m: linux.fd_t = @intCast(try sys(linux.open("/dev/ptmx", .{ .ACCMODE = .RDWR, .NOCTTY = true, .CLOEXEC = true, .NONBLOCK = true }, 0)));
            c.out = m;
            c.in = m;
            const unlock: c_int = 0;
            _ = try sys(linux.ioctl(m, linux.T.IOCSPTLCK, @intFromPtr(&unlock)));
            c.resize(size.cols, size.rows);
            const o: linux.O = .{ .ACCMODE = .RDWR, .NOCTTY = true, .CLOEXEC = true };
            ends[0] = @intCast(try sys(linux.ioctl(m, linux.T.IOCGPTPEER, @as(u32, @bitCast(o)))));
        } else {
            for (0..3) |i| {
                var fds: [2]linux.fd_t = undefined;
                _ = try sys(linux.pipe2(&fds, .{ .CLOEXEC = true }));
                const mine = if (i == 0) fds[1] else fds[0];
                ends[i] = if (i == 0) fds[0] else fds[1];
                switch (i) {
                    0 => c.in = mine,
                    1 => c.out = mine,
                    else => c.err = mine,
                }
                _ = try sys(linux.fcntl(mine, linux.F.SETFL, @as(u32, @bitCast(linux.O{ .NONBLOCK = true }))));
            }
        }
        const dir = workDir(prog.cwd);
        var env: std.ArrayList([]const u8) = .empty;
        var it = prog.env.map.iterator();
        while (it.next()) |e| if (!std.mem.eql(u8, e.key_ptr.*, "PWD")) try env.append(a, try std.fmt.allocPrint(a, "{s}={s}", .{ e.key_ptr.*, e.value_ptr.* }));
        try env.append(a, try std.fmt.allocPrint(a, "PWD={s}", .{dir}));
        const msg = try zygote.encode(a, tty != null, dir, prog.argv, env.items);
        const got = try zy.request(msg, if (tty != null) ends[0..1] else &ends);
        c.pidfd = got[0];
        c.status = got[1];
        return c;
    }

    /// To the program's process group (through its init; SIGKILL ends its whole namespace).
    pub fn signal(c: *Child, sig: linux.SIG) void {
        if (c.pidfd >= 0) _ = linux.pidfd_send_signal(c.pidfd, sig, null, 0);
    }

    /// The program's wait status, once `status` is readable: X's, which
    /// exits with the program's (128+N for signal N), or SIGKILL if the
    /// zygote went away first.
    pub fn reap(c: *Child) u32 {
        var s: u32 = 0;
        const n = linux.read(c.status, std.mem.asBytes(&s), 4);
        _ = linux.close(c.status);
        c.status = -1;
        return if (n == 4) s else @intFromEnum(linux.SIG.KILL);
    }

    /// A pty's new size (nothing without one).
    pub fn resize(c: *Child, cols: u16, rows: u16) void {
        if (!c.tty) return;
        const ws: std.posix.winsize = .{ .col = cols, .row = rows, .xpixel = 0, .ypixel = 0 };
        _ = linux.ioctl(c.out, linux.T.IOCSWINSZ, @intFromPtr(&ws));
    }

    /// The program's stdin ends (a pty's end is the EOF character instead).
    pub fn closeIn(c: *Child) void {
        if (c.tty or c.in < 0) return;
        _ = linux.close(c.in);
        c.in = -1;
    }

    /// Kills what is left of the program's namespace and closes every descriptor.
    pub fn close(c: *Child) void {
        if (c.status >= 0) c.signal(.KILL);
        for ([_]linux.fd_t{ c.pidfd, c.status, c.out, c.err, if (c.tty) -1 else c.in }) |fd| if (fd >= 0) {
            _ = linux.close(fd);
        };
    }
};

test "the working directory stays in the shared tree" {
    try std.testing.expectEqualStrings("/kw/home/user", workDir("/kw/home/user"));
    try std.testing.expectEqualStrings("/kw", workDir("/kw"));
    try std.testing.expectEqualStrings("/kw", workDir("/kwx"));
    try std.testing.expectEqualStrings("/kw", workDir("/root"));
    try std.testing.expectEqualStrings("/kw", workDir("/kw/../root"));
    try std.testing.expectEqualStrings("/kw", workDir("/kw/a/.."));
    try std.testing.expectEqualStrings("/kw", workDir("/kw/a\x00/../../root"));
}

test "kwuser's ids from /etc/passwd" {
    const passwd = "root:x:0:0:root:/root:/bin/bash\nkwuser:x:1001:1002::/kw:/bin/sh\nnobody:x:65534:65534::/:/bin/false\n";
    try std.testing.expectEqual([2]u32{ 1001, 1002 }, passwdIds(passwd, "kwuser").?);
    try std.testing.expectEqual(null, passwdIds(passwd, "root"));
    try std.testing.expectEqual(null, passwdIds(passwd, "kw"));
    try std.testing.expectEqual(null, passwdIds("kwuser:x:abc:1\n", "kwuser"));
}

test "the zygote's bwrap: no environment, nothing of a guest's" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const cmd = try zygoteCommand(arena_state.allocator(), "/usr/local/bin/kwnode");
    try std.testing.expectEqual(0, cmd.envp.len);
    var saw_zygote = false;
    for (cmd.argv) |p| {
        const s = std.mem.span(p.?);
        if (std.mem.eql(u8, s, zygote.flag)) saw_zygote = true;
        // It must outlive the thread that started it: its end is the socket's.
        try std.testing.expect(!std.mem.eql(u8, s, "--die-with-parent"));
    }
    try std.testing.expect(saw_zygote);
}
