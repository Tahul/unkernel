// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The EXEC sandbox on macOS (node/README.md, macOS nodes): sandbox.zig's
//! interface for proc.zig. kwnode runs as the node's user (`kwuser`, a
//! LaunchAgent in its GUI session), never as root, so there is no zygote
//! and no drop: each program is posix_spawn'ed directly, in a session and
//! process group of its own (POSIX_SPAWN_SETSID), with no descriptor of
//! kwnode's but its stdio (POSIX_SPAWN_CLOEXEC_DEFAULT) and every signal's
//! default action, under `sandbox-exec` with the profile `setup` built: it
//! may read anything the user can, run programs, use the network and any
//! Mach service (xcodebuild, simctl and swift need them), but write only
//! the user's home, the shared volumes' directories, the temporary
//! directories and the terminals. The profile goes in argv (-p), not a
//! file: the programs may write the home.
//!
//! A program with a pty starts as `kwnode --ctty PROGRAM...`, which makes
//! the pty (its stdin) its session's controlling terminal (TIOCSCTTY: an
//! open by posix_spawn's file actions does not, and without one shells have
//! no job control and /dev/tty is missing), then execs PROGRAM (sandbox-exec
//! and the rest). Setuid programs do not run in a sandbox; `ps` alone runs
//! outside it (it only reads). The exit comes from a kqueue
//! (EVFILT_PROC, NOTE_EXIT) that proc.zig polls as Linux's status pipe;
//! `reap` turns the wait status into Linux's (the wire's signal numbers).
//!
//! `setup` runs once at start (main thread) and fills what `Child.spawn`
//! then only reads, on EXEC streams' threads.

const std = @import("std");
const c = std.c;
/// The wire's signal numbers and wait statuses.
const linux = std.os.linux;
const os = @import("os.zig");
const darwin = @import("os_darwin.zig");
const config = @import("config.zig");
const volume = @import("volume.zig");
const sys = @import("sys.zig").sys;
const log = @import("log.zig").log;

/// A request's default directory (a guest path, as on Linux).
pub const tree = "/kw";
pub const user = "kwuser";
pub const sandbox_exec = "/usr/bin/sandbox-exec";
/// `kwnode --ctty PROGRAM [ARGS...]` (main.zig).
pub const ctty_flag = "--ctty";
/// Appended to a request's PATH, those it lacks, in this order.
const std_path = [_][]const u8{ "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin" };

/// A shared volume: where guests mount it, and its directory here.
const Mount = struct { guest: []const u8, host: []const u8 };

var home: []const u8 = "/";
/// kwnode's own path, for --ctty.
var exe: [:0]const u8 = "";
var profile: [:0]const u8 = "";
var mounts: []const Mount = &.{};
/// NAME=VALUE from kwnode's own environment and the user's entry, which the
/// guest's do not override: HOME, USER, LOGNAME, SHELL, TMPDIR.
var fixed_env: []const []const u8 = &.{};
/// kwnode's DEVELOPER_DIR=..., if it has one (a request's own wins).
var developer_dir: ?[]const u8 = null;

extern "c" fn getenv(name: [*:0]const u8) ?[*:0]const u8;
extern "c" fn _NSGetExecutablePath(buf: [*]u8, size: *u32) c_int;
extern "c" fn execve(path: [*:0]const u8, argv: [*:null]const ?[*:0]const u8, envp: [*:null]const ?[*:0]const u8) c_int;
extern "c" var environ: [*:null]const ?[*:0]const u8;
extern "c" fn _exit(code: c_int) noreturn;
extern "c" fn getrlimit(resource: c_int, rlp: *c.rlimit) c_int;
extern "c" fn setrlimit(resource: c_int, rlp: *const c.rlimit) c_int;
extern "c" fn posix_openpt(flags: c_int) c_int;
extern "c" fn grantpt(fd: c_int) c_int;
extern "c" fn unlockpt(fd: c_int) c_int;
extern "c" fn posix_spawnattr_setsigdefault(attr: *c.posix_spawnattr_t, set: *const u32) c_int;
extern "c" fn posix_spawnattr_setsigmask(attr: *c.posix_spawnattr_t, set: *const u32) c_int;

const RLIMIT_NOFILE = 8;
const TIOCSCTTY: c_ulong = 0x20007461;
const EVFILT_PROC: i16 = -5;
const EV_ADD: u16 = 0x1;
const EV_ONESHOT: u16 = 0x10;
const NOTE_EXIT: u32 = 0x80000000;

/// kwnode's soft NOFILE limit up to its hard one (and the kernel's per-process
/// cap); its programs inherit it (posix_spawn sets no limits).
pub fn raiseNofile() void {
    var l: c.rlimit = undefined;
    if (getrlimit(RLIMIT_NOFILE, &l) != 0) return;
    var cap: c_int = 0;
    var len: usize = @sizeOf(c_int);
    const per_proc: u64 = if (darwin.sysctlbyname("kern.maxfilesperproc", &cap, &len, null, 0) == 0 and cap > 0) @intCast(cap) else 10240;
    l.cur = @min(l.max, per_proc);
    _ = setrlimit(RLIMIT_NOFILE, &l);
}

/// Checks what EXEC needs here (not root, sandbox-exec, a profile it takes)
/// and builds the profile, the environment and the volumes' mapping.
pub fn setup(io: std.Io, arena: std.mem.Allocator, cfg: *const config.Config) !void {
    _ = io;
    const uid = darwin.geteuid();
    if (uid == 0) return error.Root;
    if (os.access(sandbox_exec, os.X_OK) != 0) return error.NoSandboxExec;
    const pw = c.getpwuid(uid) orelse return error.NoUser;
    const name = std.mem.span(pw.name orelse return error.NoUser);
    home = volume.realPath(arena, std.mem.span(pw.dir orelse return error.NoUser)) orelse return error.NoHome;
    if (!std.mem.eql(u8, name, user)) log("exec: programs run as {s}, not {s} (node/README.md, macOS nodes)", .{ name, user });
    var buf: [std.fs.max_path_bytes:0]u8 = @splat(0);
    var size: u32 = buf.len;
    if (_NSGetExecutablePath(&buf, &size) != 0) return error.NoExe;
    exe = volume.realPath(arena, std.mem.sliceTo(&buf, 0)) orelse return error.NoExe;

    var env: std.ArrayList([]const u8) = .empty;
    try env.append(arena, try std.fmt.allocPrint(arena, "HOME={s}", .{home}));
    try env.append(arena, try std.fmt.allocPrint(arena, "USER={s}", .{name}));
    try env.append(arena, try std.fmt.allocPrint(arena, "LOGNAME={s}", .{name}));
    try env.append(arena, try std.fmt.allocPrint(arena, "SHELL={s}", .{if (pw.shell) |s| std.mem.span(s) else "/bin/zsh"}));
    // launchd gives the session its per-user temporary directory.
    if (getenv("TMPDIR")) |t| try env.append(arena, try std.fmt.allocPrint(arena, "TMPDIR={s}", .{std.mem.span(t)}));
    fixed_env = env.items;
    if (getenv("DEVELOPER_DIR")) |d| developer_dir = try std.fmt.allocPrint(arena, "DEVELOPER_DIR={s}", .{std.mem.span(d)});

    var ms: std.ArrayList(Mount) = .empty;
    var writable: std.ArrayList([]const u8) = .empty;
    try writable.append(arena, home);
    for (cfg.volumes) |v| if (!v.block) {
        const host = volume.realPath(arena, v.dir) orelse v.dir;
        try ms.append(arena, .{ .guest = try guestPath(arena, cfg.name, v), .host = host });
        try writable.append(arena, host);
    };
    mounts = ms.items;
    profile = try buildProfile(arena, writable.items);

    // A profile sandbox-exec refuses (or a kwnode itself sandboxed) fails here, not in each program.
    const argv = [_:null]?[*:0]const u8{ sandbox_exec, "-p", profile.ptr, "/usr/bin/true" };
    const none = [_:null]?[*:0]const u8{};
    const s = darwin.runWait(&argv, &none) catch return error.NoSandboxExec;
    if (s != 0) return error.SandboxRefused;
}

/// Where the guest mounts shared volume `v` of node `node` (js/core/kwnode/volumes.ts).
fn guestPath(a: std.mem.Allocator, node: []const u8, v: config.Volume) ![]const u8 {
    if (v.path.len != 0) return v.path;
    var safe = node.len != 0 and node.len <= 64;
    for (node) |ch| safe = safe and (std.ascii.isAlphanumeric(ch) or ch == '.' or ch == '_' or ch == '-');
    return std.fmt.allocPrint(a, "/mnt/{s}/{s}", .{ if (safe) node else "node", v.name });
}

/// The sandbox profile: writes only under `writable` (real paths), the
/// temporary directories and the terminals; everything else allowed.
fn buildProfile(a: std.mem.Allocator, writable: []const []const u8) ![:0]const u8 {
    var p: std.ArrayList(u8) = .empty;
    try p.appendSlice(a, "(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write*\n");
    for (writable) |w| {
        if (std.mem.indexOfAny(u8, w, "\"\\") != null) return error.BadPath;
        try p.print(a, "  (subpath \"{s}\")\n", .{w});
    }
    try p.appendSlice(a,
        \\  (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders")
        \\  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx")
        \\  (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))
        \\
    );
    // Setuid programs cannot run sandboxed; ps only reads.
    try p.appendSlice(a, "(allow process-exec (literal \"/bin/ps\") (with no-sandbox))\n");
    // Not kwnode's own LaunchAgent: a program does not change how kwnode starts.
    try p.print(a, "(deny file-write* (subpath \"{s}/Library/LaunchAgents\"))\n", .{writable[0]});
    return p.toOwnedSliceSentinel(a, 0);
}

/// kwuser's ids: none to give (kwnode runs as the user; nothing is chowned).
pub fn kwuserIds(io: std.Io, arena: std.mem.Allocator) ?[2]u32 {
    _ = io;
    _ = arena;
    return null;
}

/// The guest directory `cwd` here: under a shared volume's guest path, the
/// same place in its directory; else (or if that is missing, or `cwd` has
/// `..`) the home.
pub fn workDir(a: std.mem.Allocator, cwd: []const u8) []const u8 {
    return mapPath(a, mounts, cwd) orelse home;
}

fn mapPath(a: std.mem.Allocator, ms: []const Mount, cwd: []const u8) ?[]const u8 {
    if (cwd.len == 0 or cwd[0] != '/' or std.mem.indexOfScalar(u8, cwd, 0) != null) return null;
    var it = std.mem.splitScalar(u8, cwd, '/');
    while (it.next()) |part| if (std.mem.eql(u8, part, "..")) return null;
    var best: ?Mount = null;
    for (ms) |m| {
        const g = std.mem.trimEnd(u8, m.guest, "/");
        if (!std.mem.startsWith(u8, cwd, g) or (cwd.len != g.len and cwd[g.len] != '/')) continue;
        if (best == null or g.len > best.?.guest.len) best = .{ .guest = g, .host = m.host };
    }
    const m = best orelse return null;
    const host = std.fmt.allocPrintSentinel(a, "{s}{s}", .{ m.host, cwd[m.guest.len..] }, 0) catch return null;
    if (os.access(host, os.F_OK) != 0) return null;
    return host;
}

/// What a program is started with.
pub const Program = struct {
    argv: []const []const u8,
    /// The guest's environment: PATH gains macOS's directories; HOME, USER,
    /// LOGNAME, SHELL and TMPDIR are this user's; PWD its directory.
    env: *const std.json.ArrayHashMap([]const u8),
    /// A guest path (workDir).
    cwd: []const u8,
};

/// The program's environment, NUL-terminated.
fn environment(a: std.mem.Allocator, env: *const std.json.ArrayHashMap([]const u8), dir: []const u8) ![:null]?[*:0]const u8 {
    var list: std.ArrayList([]const u8) = .empty;
    var path: std.ArrayList(u8) = .empty;
    var dev = developer_dir;
    var it = env.map.iterator();
    while (it.next()) |e| {
        const k = e.key_ptr.*;
        if (std.mem.eql(u8, k, "PATH")) {
            try path.appendSlice(a, e.value_ptr.*);
            continue;
        }
        if (std.mem.eql(u8, k, "DEVELOPER_DIR")) dev = null;
        var fixed = std.mem.eql(u8, k, "PWD");
        for (fixed_env) |f| fixed = fixed or (std.mem.startsWith(u8, f, k) and f[k.len] == '=');
        if (!fixed) try list.append(a, try std.fmt.allocPrint(a, "{s}={s}", .{ k, e.value_ptr.* }));
    }
    for (std_path) |d| {
        var have = false;
        var parts = std.mem.splitScalar(u8, path.items, ':');
        while (parts.next()) |p| have = have or std.mem.eql(u8, p, d);
        if (have) continue;
        if (path.items.len != 0) try path.append(a, ':');
        try path.appendSlice(a, d);
    }
    try list.append(a, try std.fmt.allocPrint(a, "PATH={s}", .{path.items}));
    try list.appendSlice(a, fixed_env);
    if (dev) |d| try list.append(a, d);
    try list.append(a, try std.fmt.allocPrint(a, "PWD={s}", .{dir}));
    const out = try a.allocSentinel(?[*:0]const u8, list.items.len, null);
    for (list.items, out) |s, *d| d.* = try a.dupeZ(u8, s);
    return out;
}

/// A started program: its process group and its stdio's descriptors here.
pub const Child = struct {
    /// The program, the leader of its session and process group.
    pid: c.pid_t = 0,
    /// Readable once the program has exited: a kqueue (EVFILT_PROC), or a
    /// pipe at its end if it was gone before the kqueue saw it.
    status: os.fd_t = -1,
    /// stdout, or a pty's master.
    out: os.fd_t = -1,
    err: os.fd_t = -1,
    /// stdin, or the same master.
    in: os.fd_t = -1,
    tty: bool = false,
    reaped: bool = false,

    pub const Tty = struct { cols: u16, rows: u16 };

    /// Starts `prog` with pipes, or with a pty of `tty`'s size. NoSandbox:
    /// setup did not run.
    pub fn spawn(a: std.mem.Allocator, prog: Program, tty: ?Tty) !Child {
        if (profile.len == 0) return error.NoSandbox;
        var ch: Child = .{ .tty = tty != null };
        errdefer ch.close();
        var fa: c.posix_spawn_file_actions_t = undefined;
        if (c.posix_spawn_file_actions_init(&fa) != 0) return error.SystemCall;
        defer _ = c.posix_spawn_file_actions_destroy(&fa);
        // The program's ends of the pipes, closed here once it has them.
        var ends: [3]os.fd_t = @splat(-1);
        defer for (ends) |fd| if (fd >= 0) {
            _ = os.close(fd);
        };
        if (tty) |size| {
            const m = posix_openpt(@bitCast(os.O{ .ACCMODE = .RDWR, .NOCTTY = true }));
            if (m < 0) return error.SystemCall;
            ch.out = m;
            ch.in = m;
            darwin.setCloexec(m);
            darwin.setNonblock(m);
            if (grantpt(m) != 0 or unlockpt(m) != 0) return error.SystemCall;
            var name: [128]u8 = @splat(0);
            if (darwin.ioctl(m, darwin.TIOCPTYGNAME, &name) != 0) return error.SystemCall;
            // Its first open resets the size: opened (not as kwnode's
            // controlling terminal) and sized before the child has it.
            const slave = os.open(@ptrCast(&name), .{ .ACCMODE = .RDWR, .NOCTTY = true, .CLOEXEC = true }, 0);
            ends[0] = @intCast(try sys(slave));
            ch.resize(size.cols, size.rows);
            for ([_]os.fd_t{ 0, 1, 2 }) |to| if (c.posix_spawn_file_actions_adddup2(&fa, ends[0], to) != 0) return error.SystemCall;
        } else {
            for (0..3) |i| {
                const p = try darwin.pipe2(true);
                const mine = if (i == 0) p[1] else p[0];
                ends[i] = if (i == 0) p[0] else p[1];
                switch (i) {
                    0 => ch.in = mine,
                    1 => ch.out = mine,
                    else => ch.err = mine,
                }
                darwin.setNonblock(mine);
                if (c.posix_spawn_file_actions_adddup2(&fa, ends[i], @intCast(i)) != 0) return error.SystemCall;
            }
        }
        const dir = workDir(a, prog.cwd);
        if (c.posix_spawn_file_actions_addchdir_np(&fa, try a.dupeZ(u8, dir)) != 0) return error.SystemCall;

        var attr: c.posix_spawnattr_t = undefined;
        if (c.posix_spawnattr_init(&attr) != 0) return error.SystemCall;
        defer _ = c.posix_spawnattr_destroy(&attr);
        if (c.posix_spawnattr_setflags(&attr, .{ .SETSID = true, .CLOEXEC_DEFAULT = true, .SETSIGDEF = true, .SETSIGMASK = true }) != 0) return error.SystemCall;
        // Every signal's default action (kwnode catches SIGPIPE and SIGIO) and none blocked.
        const all: u32 = ~@as(u32, 0);
        const none: u32 = 0;
        _ = posix_spawnattr_setsigdefault(&attr, &all);
        _ = posix_spawnattr_setsigmask(&attr, &none);

        // [kwnode --ctty] sandbox-exec -p PROFILE -- ARGV...: it looks argv[0] up in the program's PATH.
        const pre: usize = if (tty != null) 2 else 0;
        const argv = try a.allocSentinel(?[*:0]const u8, pre + 4 + prog.argv.len, null);
        if (tty != null) {
            argv[0] = exe.ptr;
            argv[1] = ctty_flag;
        }
        argv[pre..][0..4].* = .{ sandbox_exec, "-p", profile.ptr, "--" };
        for (prog.argv, argv[pre + 4 ..]) |s, *d| d.* = try a.dupeZ(u8, s);
        const envp = try environment(a, prog.env, dir);
        var pid: c.pid_t = 0;
        if (c.posix_spawn(&pid, argv[0].?, &fa, &attr, argv.ptr, envp.ptr) != 0) return error.SpawnFailed;
        ch.pid = pid;
        ch.status = try watchExit(pid);
        return ch;
    }

    /// To the program's process group (Linux signal numbers; one macOS lacks is dropped).
    pub fn signal(ch: *Child, sig: linux.SIG) void {
        if (ch.pid <= 0) return;
        const n = darwin.sigFromLinux(@truncate(@intFromEnum(sig))) orelse return;
        _ = darwin.kill(-ch.pid, n);
    }

    /// The program's wait status, once `status` is readable, as Linux's:
    /// signal numbers (and exit codes 128+N) in Linux's numbering. What is
    /// left of its process group is killed, as Linux's namespace ends with
    /// the program (a `sleep &` would hold its output open).
    pub fn reap(ch: *Child) u32 {
        const s = darwin.waitExit(ch.pid);
        ch.reaped = true;
        _ = darwin.kill(-ch.pid, 9);
        _ = os.close(ch.status);
        ch.status = -1;
        return linuxStatus(s);
    }

    /// A pty's new size (nothing without one).
    pub fn resize(ch: *Child, cols: u16, rows: u16) void {
        if (!ch.tty) return;
        const ws: std.posix.winsize = .{ .col = cols, .row = rows, .xpixel = 0, .ypixel = 0 };
        _ = darwin.ioctl(ch.out, darwin.TIOCSWINSZ, &ws);
    }

    /// The program's stdin ends (a pty's end is the EOF character instead).
    pub fn closeIn(ch: *Child) void {
        if (ch.tty or ch.in < 0) return;
        _ = os.close(ch.in);
        ch.in = -1;
    }

    /// Kills what is left of the program's process group, reaps the program
    /// and closes every descriptor.
    pub fn close(ch: *Child) void {
        if (ch.pid > 0) {
            _ = darwin.kill(-ch.pid, 9);
            if (!ch.reaped) _ = darwin.waitExit(ch.pid);
        }
        for ([_]os.fd_t{ ch.status, ch.out, ch.err, if (ch.tty) -1 else ch.in }) |fd| if (fd >= 0) {
            _ = os.close(fd);
        };
        ch.* = .{};
    }
};

/// `kwnode --ctty PROGRAM [ARGS...]`, in a new session with a pty as its
/// stdin: makes the pty the session's controlling terminal and execs
/// PROGRAM with this environment.
pub fn cttyExec(args: []const [:0]const u8) noreturn {
    if (args.len == 0) _exit(2);
    _ = darwin.ioctl(0, TIOCSCTTY, @as(c_int, 0));
    var argv: [256:null]?[*:0]const u8 = @splat(null);
    for (args[0..@min(args.len, argv.len)], 0..) |s, i| argv[i] = s.ptr;
    _ = execve(args[0].ptr, &argv, environ);
    _ = os.write(2, "kwnode --ctty: cannot exec\n", 27);
    _exit(127);
}

/// A descriptor readable once `pid` has exited.
fn watchExit(pid: c.pid_t) !os.fd_t {
    const kq = c.kqueue();
    if (kq < 0) return error.SystemCall;
    darwin.setCloexec(kq);
    const ev = [1]c.Kevent{.{ .ident = @intCast(pid), .filter = EVFILT_PROC, .flags = EV_ADD | EV_ONESHOT, .fflags = NOTE_EXIT, .data = 0, .udata = 0 }};
    var none: [0]c.Kevent = undefined;
    if (c.kevent(kq, &ev, 1, &none, 0, null) == 0) return kq;
    _ = os.close(kq);
    // Gone already (ESRCH): a pipe at its end reads at once.
    const p = try darwin.pipe2(false);
    _ = os.close(p[1]);
    return p[0];
}

/// A macOS wait status as Linux's.
fn linuxStatus(s: u32) u32 {
    const sig = s & 0x7f;
    if (sig == 0) {
        const code = (s >> 8) & 0xff;
        // A shell's 128+N for signal N.
        if (code > 128 and code <= 128 + 31) return (128 + @as(u32, darwin.sigToLinux(@intCast(code - 128)))) << 8;
        return code << 8;
    }
    if (sig == 0x7f) return s;
    return darwin.sigToLinux(@intCast(sig));
}

test "guest directories onto the shared volumes' directories" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    const ms = [_]Mount{ .{ .guest = "/mnt/mac/work", .host = "/private/tmp" }, .{ .guest = "/kw", .host = "/private/var" }, .{ .guest = "/kw/tmp", .host = "/private/tmp" } };
    try std.testing.expectEqualStrings("/private/tmp", mapPath(a, &ms, "/mnt/mac/work").?);
    try std.testing.expectEqualStrings("/private/tmp", mapPath(a, &ms, "/kw/tmp").?);
    try std.testing.expectEqualStrings("/private/var/db", mapPath(a, &ms, "/kw/db").?);
    try std.testing.expectEqual(null, mapPath(a, &ms, "/kw/no-such-dir-here"));
    try std.testing.expectEqual(null, mapPath(a, &ms, "/kwx"));
    try std.testing.expectEqual(null, mapPath(a, &ms, "/kw/../etc"));
    try std.testing.expectEqual(null, mapPath(a, &ms, "/kw/a\x00"));
    try std.testing.expectEqual(null, mapPath(a, &ms, "relative"));
    try std.testing.expectEqualStrings("/mnt/mac/work", try guestPath(a, "mac", .{ .name = "work", .dir = "/x" }));
    try std.testing.expectEqualStrings("/mnt/node/work", try guestPath(a, "a b", .{ .name = "work", .dir = "/x" }));
    try std.testing.expectEqualStrings("/kw", try guestPath(a, "mac", .{ .name = "kw", .dir = "/x", .path = "/kw" }));
}

test "wait statuses as Linux's" {
    try std.testing.expectEqual(@as(u32, 3 << 8), linuxStatus(3 << 8));
    try std.testing.expectEqual(@as(u32, 15), linuxStatus(15));
    // SIGUSR1: 30 here, 10 on Linux; also as a shell's 128+N.
    try std.testing.expectEqual(@as(u32, 10), linuxStatus(30 | 0x80));
    try std.testing.expectEqual(@as(u32, (128 + 10) << 8), linuxStatus((128 + 30) << 8));
}

test "the profile: writes only where allowed" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const p = try buildProfile(arena_state.allocator(), &.{ "/Users/kwuser", "/Users/kwuser/kw" });
    try std.testing.expect(std.mem.indexOf(u8, p, "(deny file-write*)") != null);
    try std.testing.expect(std.mem.indexOf(u8, p, "(subpath \"/Users/kwuser/kw\")") != null);
    try std.testing.expect(std.mem.indexOf(u8, p, "(deny file-write* (subpath \"/Users/kwuser/Library/LaunchAgents\"))") != null);
    try std.testing.expectError(error.BadPath, buildProfile(arena_state.allocator(), &.{"/a\")(allow file-write* (subpath \"/"}));
}
