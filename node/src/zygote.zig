// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The EXEC sandbox's zygote (node/README.md, Remote execution): kwnode
//! itself (`kwnode --zygote`), started once inside the node's bubblewrap
//! sandbox, which starts every program. A program then costs a fork of a
//! small process and its exec, not a fork of kwnode (whose leases make it
//! large), a new sandbox, setpriv and env.
//!
//! kwnode sends a request on a SOCK_SEQPACKET socket (fd 3 here): the
//! program's directory, argv and environment, with its stdio (three pipes'
//! ends, or a pty's) as SCM_RIGHTS. The zygote clones X, the init of a new
//! PID and mount namespace (its own /proc and /tmp), and answers with X's
//! pidfd and a pipe on which X's wait status comes once it exits. X forks
//! P, the program: P drops to kwuser (no groups, no capability in any set,
//! no_new_privs) before anything of the guest's is used, then execs it with
//! the guest's environment. X passes the signals it gets on to P's process
//! group and exits with P's status (128+N for signal N, as bwrap's init);
//! SIGKILL to X ends the namespace.
//!
//! The zygote and X make system calls only (no allocation after a fork);
//! the zygote is single-threaded.

const std = @import("std");
const linux = std.os.linux;
const sys = @import("sys.zig").sys;

/// `kwnode --zygote UID GID NOFILE_CUR NOFILE_MAX`, with the socket on fd 3.
pub const flag = "--zygote";
/// Where the sandbox sees kwnode's binary.
pub const exe_in_sandbox = "/run/kwnode-zygote";
/// A request's largest size (EXEC requests are at most 1 MiB of JSON).
pub const max_msg = 4 << 20;
const sock: linux.fd_t = 3;
const default_path = "/usr/local/bin:/usr/bin:/bin";

// --- the wire ------------------------------------------------------------------

/// A request: [u8 tty][u32 argc][u32 envc], then the directory, argv and
/// the environment (NAME=value) as NUL-terminated strings.
pub fn encode(a: std.mem.Allocator, tty: bool, cwd: []const u8, argv: []const []const u8, env: []const []const u8) ![]u8 {
    var b: std.ArrayList(u8) = .empty;
    try b.append(a, @intFromBool(tty));
    try b.appendSlice(a, std.mem.asBytes(&@as(u32, @intCast(argv.len))));
    try b.appendSlice(a, std.mem.asBytes(&@as(u32, @intCast(env.len))));
    for ([_][]const []const u8{ &.{cwd}, argv, env }) |list| for (list) |s| {
        if (std.mem.indexOfScalar(u8, s, 0) != null) return error.BadRequest;
        try b.appendSlice(a, s);
        try b.append(a, 0);
    };
    return b.items;
}

/// A decoded request: pointers into the message.
const Decoded = struct {
    tty: bool,
    cwd: [*:0]const u8,
    argv: [:null]?[*:0]const u8,
    envp: [:null]?[*:0]const u8,
};

fn decode(msg: []u8, argv_buf: [][*:0]const u8) !Decoded {
    if (msg.len < 9) return error.BadRequest;
    const argc = std.mem.readInt(u32, msg[1..5], .little);
    const envc = std.mem.readInt(u32, msg[5..9], .little);
    if (argc == 0 or @as(u64, argc) + envc + 4 > argv_buf.len) return error.BadRequest;
    var at: usize = 9;
    var strs: usize = 0;
    const want = 1 + @as(usize, argc) + envc;
    // argv_buf holds the directory, then argv and NULL, then the environment and NULL.
    while (strs < want) : (strs += 1) {
        const end = std.mem.indexOfScalarPos(u8, msg, at, 0) orelse return error.BadRequest;
        const slot = if (strs == 0) 0 else if (strs <= argc) strs else strs + 1;
        argv_buf[slot] = @ptrCast(msg[at..end :0].ptr);
        at = end + 1;
    }
    if (at != msg.len) return error.BadRequest;
    const all: [*]?[*:0]const u8 = @ptrCast(argv_buf.ptr);
    all[1 + argc] = null;
    all[2 + argc + envc] = null;
    return .{
        .tty = msg[0] != 0,
        .cwd = argv_buf[0],
        .argv = all[1 .. 1 + argc :null],
        .envp = all[2 + argc .. 2 + argc + envc :null],
    };
}

/// Sends `data` with `fds` (SCM_RIGHTS).
pub fn sendFds(fd: linux.fd_t, data: []const u8, fds: []const linux.fd_t) !void {
    var ctl: [64]u8 align(8) = undefined;
    const iov = [_]std.posix.iovec_const{.{ .base = data.ptr, .len = data.len }};
    var msg: linux.msghdr_const = .{ .name = null, .namelen = 0, .iov = &iov, .iovlen = 1, .control = null, .controllen = 0, .flags = 0 };
    if (fds.len != 0) {
        const hdr: *linux.cmsghdr = @ptrCast(&ctl);
        hdr.* = .{ .len = @sizeOf(linux.cmsghdr) + 4 * fds.len, .level = linux.SOL.SOCKET, .type = linux.SCM.RIGHTS };
        @memcpy(ctl[@sizeOf(linux.cmsghdr)..][0 .. 4 * fds.len], std.mem.sliceAsBytes(fds));
        msg.control = &ctl;
        msg.controllen = std.mem.alignForward(usize, hdr.len, @sizeOf(usize));
    }
    while (true) {
        const rc = linux.sendmsg(fd, &msg, linux.MSG.NOSIGNAL);
        switch (linux.errno(rc)) {
            .SUCCESS => return,
            .INTR => continue,
            else => return error.SendFailed,
        }
    }
}

/// The next message into `buf` (0: the peer is gone) and up to 4 descriptors (close-on-exec).
pub fn recvFds(fd: linux.fd_t, buf: []u8, fds: *[4]linux.fd_t, nfds: *usize) !usize {
    var ctl: [64]u8 align(8) = undefined;
    var iov = [_]std.posix.iovec{.{ .base = buf.ptr, .len = buf.len }};
    var msg: linux.msghdr = .{ .name = null, .namelen = 0, .iov = &iov, .iovlen = 1, .control = &ctl, .controllen = ctl.len, .flags = 0 };
    const n = while (true) {
        const rc = linux.recvmsg(fd, &msg, linux.MSG.CMSG_CLOEXEC);
        switch (linux.errno(rc)) {
            .SUCCESS => break rc,
            .INTR => continue,
            else => return error.RecvFailed,
        }
    };
    nfds.* = 0;
    if (msg.controllen >= @sizeOf(linux.cmsghdr)) {
        const hdr: *const linux.cmsghdr = @ptrCast(&ctl);
        if (hdr.level == linux.SOL.SOCKET and hdr.type == linux.SCM.RIGHTS) {
            const k = @min((hdr.len - @sizeOf(linux.cmsghdr)) / 4, 4);
            for (0..k) |i| fds[i] = std.mem.readInt(i32, ctl[@sizeOf(linux.cmsghdr) + 4 * i ..][0..4], .little);
            nfds.* = k;
        }
    }
    if (msg.flags & linux.MSG.TRUNC != 0 or msg.flags & linux.MSG.CTRUNC != 0) {
        for (fds[0..nfds.*]) |f| _ = linux.close(f);
        nfds.* = 0;
        return error.Truncated;
    }
    return n;
}

// --- the zygote ------------------------------------------------------------------

const Ids = struct { uid: u32, gid: u32, nofile: linux.rlimit };

/// `kwnode --zygote ...`: serves requests until kwnode's end of the socket closes.
pub fn main(args: []const []const u8) u8 {
    if (args.len != 4) return 2;
    const ids: Ids = .{
        .uid = std.fmt.parseInt(u32, args[0], 10) catch return 2,
        .gid = std.fmt.parseInt(u32, args[1], 10) catch return 2,
        .nofile = .{ .cur = std.fmt.parseInt(u64, args[2], 10) catch return 2, .max = std.fmt.parseInt(u64, args[3], 10) catch return 2 },
    };
    if (ids.uid == 0 or ids.gid == 0) return 2;
    becomeKwuser(ids) catch return 1;
    // A status pipe whose reader is gone: EPIPE, not death.
    const ign: linux.Sigaction = .{ .handler = .{ .handler = linux.SIG.IGN }, .mask = linux.sigemptyset(), .flags = 0 };
    _ = linux.sigaction(.PIPE, &ign, null);
    var chld = linux.sigemptyset();
    linux.sigaddset(&chld, .CHLD);
    _ = linux.sigprocmask(linux.SIG.BLOCK, &chld, null);
    const sfd: linux.fd_t = @intCast(sys(linux.signalfd(-1, &chld, linux.SFD.CLOEXEC | linux.SFD.NONBLOCK)) catch return 1);
    const buf = std.heap.page_allocator.alloc(u8, max_msg) catch return 1;
    const slots = std.heap.page_allocator.alloc([*:0]const u8, 1 << 16) catch return 1;
    // Each X's status pipe, by pid.
    var waiting: std.AutoHashMapUnmanaged(linux.pid_t, linux.fd_t) = .empty;
    const gpa = std.heap.page_allocator;
    while (true) {
        var pfd = [_]linux.pollfd{ .{ .fd = sock, .events = linux.POLL.IN, .revents = 0 }, .{ .fd = sfd, .events = linux.POLL.IN, .revents = 0 } };
        _ = linux.poll(&pfd, 2, -1);
        if (pfd[1].revents != 0) {
            var si: linux.signalfd_siginfo = undefined;
            while (linux.errno(linux.read(sfd, std.mem.asBytes(&si), @sizeOf(linux.signalfd_siginfo))) == .SUCCESS) {}
            while (true) {
                var s: u32 = 0;
                const rc = linux.waitpid(-1, &s, linux.W.NOHANG);
                if (linux.errno(rc) != .SUCCESS or rc == 0) break;
                if (waiting.fetchRemove(@intCast(rc))) |kv| {
                    _ = linux.write(kv.value, std.mem.asBytes(&s), 4);
                    _ = linux.close(kv.value);
                }
            }
        }
        if (pfd[0].revents == 0) continue;
        var fds: [4]linux.fd_t = undefined;
        var nfds: usize = 0;
        const n = recvFds(sock, buf, &fds, &nfds) catch |e| switch (e) {
            error.Truncated => {
                answer(-@as(i32, @intFromEnum(linux.E.@"2BIG")), &.{});
                continue;
            },
            else => return 0,
        };
        // kwnode is gone: the X's die with their parent (PDEATHSIG), and their namespaces with them.
        if (n == 0) return 0;
        defer for (fds[0..nfds]) |f| {
            _ = linux.close(f);
        };
        const req = decode(buf[0..n], slots) catch {
            answer(-@as(i32, @intFromEnum(linux.E.INVAL)), &.{});
            continue;
        };
        if (nfds != (if (req.tty) @as(usize, 1) else 3)) {
            answer(-@as(i32, @intFromEnum(linux.E.BADF)), &.{});
            continue;
        }
        const stdio: [3]linux.fd_t = if (req.tty) @splat(fds[0]) else fds[0..3].*;
        var st: [2]linux.fd_t = undefined;
        if (linux.errno(linux.pipe2(&st, .{ .CLOEXEC = true })) != .SUCCESS) {
            answer(-@as(i32, @intFromEnum(linux.E.MFILE)), &.{});
            continue;
        }
        waiting.ensureUnusedCapacity(gpa, 1) catch {
            _ = linux.close(st[0]);
            _ = linux.close(st[1]);
            answer(-@as(i32, @intFromEnum(linux.E.NOMEM)), &.{});
            continue;
        };
        var pidfd: linux.fd_t = -1;
        // fork() with a new PID and mount namespace, and X's pidfd (CLONE_PIDFD writes it to parent_tid).
        const rc = linux.syscall5(.clone, linux.CLONE.NEWPID | linux.CLONE.NEWNS | linux.CLONE.PIDFD | @intFromEnum(linux.SIG.CHLD), 0, @intFromPtr(&pidfd), 0, 0);
        switch (linux.errno(rc)) {
            .SUCCESS => {},
            else => |e| {
                _ = linux.close(st[0]);
                _ = linux.close(st[1]);
                answer(-@as(i32, @intFromEnum(e)), &.{});
                continue;
            },
        }
        if (rc == 0) init(req, stdio, req.tty, ids, sfd);
        waiting.putAssumeCapacity(@intCast(rc), st[1]);
        answer(0, &.{ pidfd, st[0] });
        _ = linux.close(pidfd);
        _ = linux.close(st[0]);
    }
}

/// The zygote (and each X after it) runs as kwuser, keeping the capabilities
/// bwrap gave it. Its programs' NFS access checks are then cached: the NFS
/// client trusts a cached access only if it is newer than the caller's
/// "login", the start of its oldest ancestor with the same uid, gids and
/// groups (nfs_access_login_time(), Linux 5.17): as root's child each
/// program was a login of its own, and paid a round trip to the server for
/// its chdir and each first look at a file in /kw (21 ms from ipseity). A
/// program cannot use these capabilities: it has none (ptrace needs the
/// tracee's), and its PID namespace does not see the zygote.
fn becomeKwuser(ids: Ids) !void {
    const hdr = extern struct { version: u32, pid: i32 }{ .version = 0x20080522, .pid = 0 };
    var caps: [2]linux.cap_user_data_t = undefined;
    _ = try sys(linux.syscall2(.capget, @intFromPtr(&hdr), @intFromPtr(&caps)));
    _ = try sys(linux.prctl(@intFromEnum(linux.PR.SET_KEEPCAPS), 1, 0, 0, 0));
    _ = try sys(linux.setgroups(0, &[_]linux.gid_t{}));
    _ = try sys(linux.setresgid(ids.gid, ids.gid, ids.gid));
    _ = try sys(linux.setresuid(ids.uid, ids.uid, ids.uid));
    _ = try sys(linux.prctl(@intFromEnum(linux.PR.SET_KEEPCAPS), 0, 0, 0, 0));
    // setresuid() cleared the effective set; the permitted one is bwrap's.
    for (&caps) |*c| {
        c.effective = c.permitted;
        c.inheritable = 0;
    }
    _ = try sys(linux.syscall2(.capset, @intFromPtr(&hdr), @intFromPtr(&caps)));
}

fn answer(err: i32, fds: []const linux.fd_t) void {
    sendFds(sock, std.mem.asBytes(&err), fds) catch {};
}

/// X: PID 1 of the program's namespace.
fn init(req: Decoded, stdio: [3]linux.fd_t, tty: bool, ids: Ids, zygote_sfd: linux.fd_t) noreturn {
    _ = linux.close(sock);
    _ = linux.close(zygote_sfd);
    // The zygote gone (kwnode gone): this namespace ends.
    _ = linux.prctl(@intFromEnum(linux.PR.SET_PDEATHSIG), @intFromEnum(linux.SIG.KILL), 0, 0, 0);
    _ = linux.prctl(@intFromEnum(linux.PR.SET_NAME), @intFromPtr("kwnode-init"), 0, 0, 0);
    // Its own /proc (its PIDs) and /tmp, not seen by the sandbox's other programs.
    if (linux.errno(linux.mount(null, "/", null, linux.MS.REC | linux.MS.PRIVATE, 0)) != .SUCCESS or
        linux.errno(linux.mount("proc", "/proc", "proc", linux.MS.NOSUID | linux.MS.NODEV | linux.MS.NOEXEC, 0)) != .SUCCESS or
        linux.errno(linux.mount("tmpfs", "/tmp", "tmpfs", linux.MS.NOSUID | linux.MS.NODEV, @intFromPtr("mode=1777"))) != .SUCCESS)
        fail(stdio[2], "kwnode: cannot set up the sandbox", "", linux.E.PERM);
    // A handler for each signal (PID 1 is sent only those it handles), all
    // blocked and read from a signalfd.
    const h: linux.Sigaction = .{ .handler = .{ .handler = noop }, .mask = linux.sigfillset(), .flags = linux.SA.RESTART };
    var sig: u32 = 1;
    while (sig <= 64) : (sig += 1) if (sig != 9 and sig != 19) {
        _ = linux.sigaction(@enumFromInt(sig), &h, null);
    };
    const all = linux.sigfillset();
    _ = linux.sigprocmask(linux.SIG.SETMASK, &all, null);
    const sfd: linux.fd_t = @intCast(sys(linux.signalfd(-1, &all, linux.SFD.CLOEXEC)) catch fail(stdio[2], "kwnode: cannot set up the sandbox", "", linux.E.MFILE));
    const prc = linux.fork();
    if (linux.errno(prc) != .SUCCESS) fail(stdio[2], "kwnode: cannot start the process", "", linux.errno(prc));
    if (prc == 0) program(req, stdio, tty, ids, sfd);
    for (stdio) |f| _ = linux.close(f);
    const p: linux.pid_t = @intCast(prc);
    while (true) {
        var si: linux.signalfd_siginfo = undefined;
        if (linux.read(sfd, std.mem.asBytes(&si), @sizeOf(linux.signalfd_siginfo)) != @sizeOf(linux.signalfd_siginfo)) continue;
        if (si.signo != @intFromEnum(linux.SIG.CHLD)) {
            _ = linux.kill(-p, @enumFromInt(si.signo));
            continue;
        }
        while (true) {
            var s: u32 = 0;
            const rc = linux.waitpid(-1, &s, linux.W.NOHANG);
            if (linux.errno(rc) != .SUCCESS or rc == 0) break;
            if (rc != prc) continue;
            linux.exit_group(if (linux.W.IFSIGNALED(s)) 128 + @as(i32, @intCast(@intFromEnum(linux.W.TERMSIG(s)))) else linux.W.EXITSTATUS(s));
        }
    }
}

fn noop(_: linux.SIG) callconv(.c) void {}

/// P: the program, as kwuser.
fn program(req: Decoded, stdio: [3]linux.fd_t, tty: bool, ids: Ids, init_sfd: linux.fd_t) noreturn {
    _ = linux.close(init_sfd);
    // Its own session and process group (signals go to the group), and the pty as its terminal.
    _ = linux.setsid();
    if (tty) _ = linux.ioctl(stdio[0], linux.T.IOCSCTTY, 0);
    for (stdio, 0..) |fd, i| _ = linux.dup2(fd, @intCast(i));
    const dfl: linux.Sigaction = .{ .handler = .{ .handler = linux.SIG.DFL }, .mask = linux.sigemptyset(), .flags = 0 };
    var sig: u32 = 1;
    while (sig <= 64) : (sig += 1) if (sig != 9 and sig != 19) {
        _ = linux.sigaction(@enumFromInt(sig), &dfl, null);
    };
    const none = linux.sigemptyset();
    _ = linux.sigprocmask(linux.SIG.SETMASK, &none, null);
    // The usual soft limit, not kwnode's raised one (select() breaks past 1024).
    _ = linux.setrlimit(.NOFILE, &ids.nofile);
    // kwuser (as the zygote already is) with nothing to regain root with: the
    // bounding set emptied (while CAP_SETPCAP is still held), no groups, the
    // ids, every capability set, no_new_privs.
    var cap: u32 = 0;
    while (cap < 64) : (cap += 1) _ = linux.prctl(@intFromEnum(linux.PR.CAPBSET_DROP), cap, 0, 0, 0);
    if (linux.errno(linux.setgroups(0, &[_]linux.gid_t{})) != .SUCCESS or
        linux.errno(linux.setresgid(ids.gid, ids.gid, ids.gid)) != .SUCCESS or
        linux.errno(linux.setresuid(ids.uid, ids.uid, ids.uid)) != .SUCCESS)
        fail(2, "kwnode: cannot drop to kwuser", "", linux.E.PERM);
    // (std's cap_user_header_t has a usize pid: the kernel's is an int at offset 4.)
    const hdr = extern struct { version: u32, pid: i32 }{ .version = 0x20080522, .pid = 0 };
    const zero = [2]linux.cap_user_data_t{ .{ .effective = 0, .permitted = 0, .inheritable = 0 }, .{ .effective = 0, .permitted = 0, .inheritable = 0 } };
    if (linux.errno(linux.syscall2(.capset, @intFromPtr(&hdr), @intFromPtr(&zero))) != .SUCCESS) linux.exit_group(126);
    _ = linux.prctl(47, 4, 0, 0, 0); // PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL
    _ = linux.prctl(@intFromEnum(linux.PR.SET_NO_NEW_PRIVS), 1, 0, 0, 0);
    if (linux.geteuid() == 0 or linux.getegid() == 0) linux.exit_group(126);
    // Only now does anything of the guest's take effect.
    const cd = linux.errno(linux.chdir(req.cwd));
    if (cd != .SUCCESS) fail(2, "kwnode: ", std.mem.span(req.cwd), cd);
    _ = linux.close_range(3, std.math.maxInt(linux.fd_t), .{ .UNSHARE = false, .CLOEXEC = false });
    execPath(req.argv, req.envp);
}

/// execvpe: argv[0] as a path, or found in the environment's PATH.
fn execPath(argv: [:null]?[*:0]const u8, envp: [:null]?[*:0]const u8) noreturn {
    const name = std.mem.span(argv[0].?);
    if (std.mem.indexOfScalar(u8, name, '/') != null) {
        fail(2, "kwnode: ", name, linux.errno(linux.execve(argv[0].?, argv.ptr, envp.ptr)));
    }
    var path: []const u8 = default_path;
    for (envp) |e| {
        const s = std.mem.span(e.?);
        if (std.mem.startsWith(u8, s, "PATH=")) path = s[5..];
    }
    var denied = false;
    var buf: [4096]u8 = undefined;
    var it = std.mem.splitScalar(u8, path, ':');
    while (it.next()) |dir_| {
        const dir = if (dir_.len == 0) "." else dir_;
        if (dir.len + 1 + name.len + 1 > buf.len) continue;
        @memcpy(buf[0..dir.len], dir);
        buf[dir.len] = '/';
        @memcpy(buf[dir.len + 1 ..][0..name.len], name);
        buf[dir.len + 1 + name.len] = 0;
        const e = linux.errno(linux.execve(@ptrCast(&buf), argv.ptr, envp.ptr));
        switch (e) {
            .NOENT, .NOTDIR => {},
            .ACCES => denied = true,
            else => fail(2, "kwnode: ", name, e),
        }
    }
    fail(2, "kwnode: ", name, if (denied) .ACCES else .NOENT);
}

/// "kwnode: NAME: why" on `fd`, then the exit status of a shell that could not run it.
fn fail(fd: linux.fd_t, prefix: []const u8, name: []const u8, e: linux.E) noreturn {
    const why = switch (e) {
        .NOENT => "No such file or directory",
        .ACCES => "Permission denied",
        .NOEXEC => "Exec format error",
        .NOTDIR => "Not a directory",
        .PERM => "Operation not permitted",
        else => "cannot run it",
    };
    for ([_][]const u8{ prefix, name, if (name.len != 0) ": " else "", why, "\n" }) |s| _ = linux.write(fd, s.ptr, s.len);
    linux.exit_group(if (e == .NOENT) 127 else 126);
}

test "requests round-trip; malformed ones are refused" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    const msg = try encode(a, true, "/kw/src", &.{ "make", "-j8" }, &.{ "PATH=/usr/bin", "PWD=/kw/src" });
    var slots: [16][*:0]const u8 = undefined;
    const d = try decode(msg, &slots);
    try std.testing.expect(d.tty);
    try std.testing.expectEqualStrings("/kw/src", std.mem.span(d.cwd));
    try std.testing.expectEqual(2, d.argv.len);
    try std.testing.expectEqualStrings("-j8", std.mem.span(d.argv[1].?));
    try std.testing.expectEqual(null, d.argv.ptr[2]);
    try std.testing.expectEqualStrings("PWD=/kw/src", std.mem.span(d.envp[1].?));
    try std.testing.expectEqual(null, d.envp.ptr[2]);
    try std.testing.expectError(error.BadRequest, encode(a, false, "/kw", &.{"a\x00b"}, &.{}));
    // No argv, a string without its NUL, bytes after the last string, more strings than room.
    try std.testing.expectError(error.BadRequest, decode(try encode(a, false, "/kw", &.{}, &.{}), &slots));
    const cut = try encode(a, false, "/kw", &.{"ls"}, &.{});
    try std.testing.expectError(error.BadRequest, decode(cut[0 .. cut.len - 1], &slots));
    var extra = try a.dupe(u8, cut);
    extra = try std.mem.concat(a, u8, &.{ extra, "x" });
    try std.testing.expectError(error.BadRequest, decode(extra, &slots));
    var small: [3][*:0]const u8 = undefined;
    try std.testing.expectError(error.BadRequest, decode(msg, &small));
}

test "requests from random bytes: decoded or refused, never a crash" {
    var rng = std.Random.DefaultPrng.init(7);
    const r = rng.random();
    var buf: [128]u8 = undefined;
    var slots: [32][*:0]const u8 = undefined;
    for (0..20000) |_| {
        const n = r.uintLessThan(usize, buf.len);
        r.bytes(buf[0..n]);
        if (n >= 9) {
            std.mem.writeInt(u32, buf[1..5], r.uintLessThan(u32, 5), .little);
            std.mem.writeInt(u32, buf[5..9], r.uintLessThan(u32, 5), .little);
            for (buf[9..n]) |*b| if (r.uintLessThan(u8, 4) == 0) {
                b.* = 0;
            };
        }
        const d = decode(buf[0..n], &slots) catch continue;
        for (d.argv) |p| _ = std.mem.span(p.?);
        for (d.envp) |p| _ = std.mem.span(p.?);
    }
}
