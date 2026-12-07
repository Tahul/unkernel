// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The EXEC sandbox (node/README.md, Remote execution): how a program of
//! this machine is started for a guest. bubblewrap runs as root (Ubuntu's
//! AppArmor refuses user namespaces to others) with an empty environment
//! and builds the sandbox: this machine's /usr and /etc read-only, the
//! shared tree /kw read-write, a private /tmp, its own /proc, /dev and
//! PIDs. setpriv then drops to `kwuser` (no groups, no capability in any
//! set, the bounding set included, no_new_privs), and only then does
//! `env -i` give the program the guest's environment: nothing the guest
//! sends reaches a process that runs as root (LD_PRELOAD into bwrap would
//! be root on this machine).
//!
//! `setup` runs once at start (main thread); the rest on an EXEC stream's
//! thread. After fork the child makes system calls only.

const std = @import("std");
const linux = std.os.linux;
const sys = @import("sys.zig").sys;

/// The machine-wide shared tree, the same path on every machine.
pub const tree = "/kw";
pub const user = "kwuser";
pub const bwrap = "/usr/bin/bwrap";
const setpriv = "/usr/bin/setpriv";
const env_bin = "/usr/bin/env";

/// The outer bwrap ignores these, so that a signal for the process group
/// reaches the program without killing the sandbox around it (`env
/// --default-signal` restores them inside); SIGKILL still ends it all.
const ignored = [_]linux.SIG{ .HUP, .INT, .QUIT, .USR1, .USR2, .PIPE, .ALRM, .TERM, .TSTP, .TTIN, .TTOU, .XCPU, .XFSZ, .VTALRM, .PROF };

var uid: u32 = 0;
var gid: u32 = 0;
/// bwrap's arguments for /bin, /lib and the like: a symlink into /usr here
/// is one in the sandbox too.
var root_args: std.ArrayList([]const u8) = .empty;
/// bwrap's arguments for the GPU's devices, with `gpu = true`.
var gpu_args: std.ArrayList([]const u8) = .empty;

/// Checks what EXEC needs on this machine; with `gpu`, programs see the
/// GPU's devices (/dev/nvidia*, /dev/dri).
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

pub fn setup(io: std.Io, arena: std.mem.Allocator, gpu: bool) !void {
    if (linux.geteuid() != 0) return error.NotRoot;
    for ([_][*:0]const u8{ bwrap, setpriv, env_bin }) |p| if (linux.access(p, linux.X_OK) != 0) return error.NoBubblewrapOrSetpriv;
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
    if (!gpu) return;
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

/// bwrap's argv and environment (empty) for `prog`, NUL-terminated.
pub const Command = struct {
    argv: [:null]?[*:0]const u8,
    envp: [:null]?[*:0]const u8,
};

pub fn command(a: std.mem.Allocator, prog: Program) !Command {
    var args: std.ArrayList([]const u8) = .empty;
    const dir = workDir(prog.cwd);
    try args.appendSlice(a, &.{ bwrap, "--die-with-parent", "--unshare-pid", "--ro-bind", "/usr", "/usr" });
    try args.appendSlice(a, root_args.items);
    try args.appendSlice(a, &.{ "--ro-bind", "/etc", "/etc" });
    // Ubuntu's /etc/resolv.conf points into it.
    try args.appendSlice(a, &.{ "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve" });
    try args.appendSlice(a, &.{ "--proc", "/proc", "--dev", "/dev", "--perms", "1777", "--tmpfs", "/tmp", "--bind", tree, tree, "--chdir", dir });
    try args.appendSlice(a, gpu_args.items);
    try args.appendSlice(a, &.{ "--cap-add", "CAP_SETUID", "--cap-add", "CAP_SETGID", "--" });
    try args.appendSlice(a, &.{ setpriv, try std.fmt.allocPrint(a, "--reuid={d}", .{uid}), try std.fmt.allocPrint(a, "--regid={d}", .{gid}), "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--" });
    // The guest's environment from here on only, as kwuser.
    try args.appendSlice(a, &.{ env_bin, "-i", "--default-signal", "--" });
    var it = prog.env.map.iterator();
    while (it.next()) |e| if (!std.mem.eql(u8, e.key_ptr.*, "PWD")) try args.append(a, try std.fmt.allocPrint(a, "{s}={s}", .{ e.key_ptr.*, e.value_ptr.* }));
    try args.append(a, try std.fmt.allocPrint(a, "PWD={s}", .{dir}));
    try args.appendSlice(a, prog.argv);
    const argv = try a.allocSentinel(?[*:0]const u8, args.items.len, null);
    for (args.items, argv) |s, *d| d.* = try a.dupeZ(u8, s);
    return .{ .argv = argv, .envp = try a.allocSentinel(?[*:0]const u8, 0, null) };
}

/// A started program: its process group and its stdio's descriptors here.
pub const Child = struct {
    pid: linux.pid_t = 0,
    pidfd: linux.fd_t = -1,
    /// stdout, or a pty's master.
    out: linux.fd_t = -1,
    err: linux.fd_t = -1,
    /// stdin, or the same master.
    in: linux.fd_t = -1,
    tty: bool = false,

    pub const Tty = struct { cols: u16, rows: u16 };

    /// Starts `cmd` with pipes, or with a pty of `tty`'s size. ExecFailed:
    /// bwrap did not start.
    pub fn spawn(cmd: Command, tty: ?Tty) !Child {
        var c: Child = .{ .tty = tty != null };
        errdefer c.close();
        // The child's ends, closed here after the fork.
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
        // The child writes its errno here if bwrap does not start.
        var report: [2]linux.fd_t = undefined;
        _ = try sys(linux.pipe2(&report, .{ .CLOEXEC = true }));
        defer _ = linux.close(report[0]);
        const stdio: [3]linux.fd_t = if (tty != null) @splat(ends[0]) else ends;
        const rc = linux.fork();
        if (linux.errno(rc) != .SUCCESS) {
            _ = linux.close(report[1]);
            return error.Fork;
        }
        if (rc == 0) child(stdio, tty != null, report[1], cmd.argv.ptr, cmd.envp.ptr);
        _ = linux.close(report[1]);
        c.pid = @intCast(rc);
        var e: i32 = 0;
        if (linux.read(report[0], std.mem.asBytes(&e), 4) == 4) {
            var s: u32 = 0;
            _ = linux.waitpid(c.pid, &s, 0);
            c.pid = 0;
            return error.ExecFailed;
        }
        c.pidfd = @intCast(try sys(linux.pidfd_open(c.pid, 0)));
        return c;
    }

    /// After fork: system calls only (other threads held locks at the fork).
    fn child(stdio: [3]linux.fd_t, tty: bool, report: linux.fd_t, argv: [*:null]const ?[*:0]const u8, envp: [*:null]const ?[*:0]const u8) noreturn {
        // Its own session and process group (signals go to the group), and the pty as its terminal.
        _ = linux.setsid();
        if (tty) _ = linux.ioctl(stdio[0], linux.T.IOCSCTTY, 0);
        for (stdio, 0..) |fd, i| _ = linux.dup2(fd, @intCast(i));
        const ign: linux.Sigaction = .{ .handler = .{ .handler = linux.SIG.IGN }, .mask = linux.sigemptyset(), .flags = 0 };
        for (ignored) |sig| _ = linux.sigaction(sig, &ign, null);
        const none = linux.sigemptyset();
        _ = linux.sigprocmask(linux.SIG.SETMASK, &none, null);
        // The thread that forked waits for it: its end is kwnode's.
        _ = linux.prctl(@intFromEnum(linux.PR.SET_PDEATHSIG), @intFromEnum(linux.SIG.KILL), 0, 0, 0);
        // No descriptor of kwnode's (other sessions' sockets) reaches the sandbox.
        _ = linux.close_range(3, std.math.maxInt(linux.fd_t), .{ .UNSHARE = false, .CLOEXEC = true });
        // The usual soft limit, not kwnode's raised one (select() breaks past 1024).
        _ = linux.setrlimit(.NOFILE, &program_nofile);
        const e: i32 = @intFromEnum(linux.errno(linux.execve(bwrap, argv, envp)));
        _ = linux.write(report, std.mem.asBytes(&e), 4);
        linux.exit_group(127);
    }

    /// To the process group (the sandbox's outer bwrap ignores all but SIGKILL and SIGSTOP).
    pub fn signal(c: *Child, sig: linux.SIG) void {
        if (c.pid > 0) _ = linux.kill(-c.pid, sig);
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

    /// Kills what is left of the process group and closes every descriptor.
    pub fn close(c: *Child) void {
        if (c.pid > 0) {
            var s: u32 = 0;
            _ = linux.kill(-c.pid, .KILL);
            _ = linux.waitpid(c.pid, &s, 0);
        }
        for ([_]linux.fd_t{ c.pidfd, c.out, c.err, if (c.tty) -1 else c.in }) |fd| if (fd >= 0) {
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

test "the guest's environment reaches only the program, after setpriv" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    var env: std.json.ArrayHashMap([]const u8) = .{};
    try env.map.put(a, "LD_PRELOAD", "/kw/evil.so");
    try env.map.put(a, "PWD", "/elsewhere");
    try env.map.put(a, "A", "x=y");
    const cmd = try command(a, .{ .argv = &.{ "make", "-j8" }, .env = &env, .cwd = "/kw/src" });
    // bwrap and setpriv run as root: with no environment at all.
    try std.testing.expectEqual(0, cmd.envp.len);
    var args: std.ArrayList([]const u8) = .empty;
    for (cmd.argv) |p| try args.append(a, std.mem.span(p.?));
    const items = args.items;
    const at_env = for (items, 0..) |s, i| {
        if (std.mem.eql(u8, s, env_bin)) break i;
    } else return error.NoEnv;
    // setpriv comes before env, every variable after it.
    const at_setpriv = for (items, 0..) |s, i| {
        if (std.mem.eql(u8, s, setpriv)) break i;
    } else return error.NoSetpriv;
    try std.testing.expect(at_setpriv < at_env);
    for (items[0..at_env]) |s| try std.testing.expect(std.mem.indexOf(u8, s, "evil") == null);
    try std.testing.expectEqualStrings("-i", items[at_env + 1]);
    try std.testing.expectEqualStrings("--", items[at_env + 3]);
    const rest = items[at_env + 4 ..];
    try std.testing.expectEqualStrings("LD_PRELOAD=/kw/evil.so", rest[0]);
    try std.testing.expectEqualStrings("A=x=y", rest[1]);
    try std.testing.expectEqualStrings("PWD=/kw/src", rest[2]);
    try std.testing.expectEqualStrings("make", rest[3]);
    try std.testing.expectEqualStrings("-j8", rest[4]);
    try std.testing.expectEqual(5, rest.len);
}
