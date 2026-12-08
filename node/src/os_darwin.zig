// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! os.zig on macOS: libSystem's calls under std.os.linux's conventions (a
//! usize result, -errno on failure), so that the portable code reads the
//! same on both. `socket` takes SOCK.CLOEXEC and SOCK.NONBLOCK (std.c's shim
//! bits) and sets them with fcntl, and SO_NOSIGPIPE. Also what only the
//! macOS code uses: file and file system state, hole punching, signal
//! numbers to and from Linux's (the wire's), a tool run to its end.
//!
//! Any thread.

const std = @import("std");
const c = std.c;

pub const fd_t = c.fd_t;
pub const pid_t = c.pid_t;
pub const socklen_t = c.socklen_t;
pub const mode_t = c.mode_t;
pub const E = c.E;
pub const O = c.O;
pub const AF = c.AF;
pub const SOCK = c.SOCK;
pub const SOL = c.SOL;
pub const SO = c.SO;
pub const SHUT = c.SHUT;
pub const IPPROTO = c.IPPROTO;
pub const POLL = c.POLL;
pub const pollfd = c.pollfd;
pub const sockaddr = c.sockaddr;
pub const F_OK = 0;
pub const X_OK = 1;

pub const F_FULLFSYNC = 51;
pub const F_PUNCHHOLE = 99;
pub const TIOCSWINSZ: c_ulong = 0x80087467;
/// _IOC(IOC_OUT, 't', 83, 128): the pty's slave's path (ptsname, but thread-safe).
pub const TIOCPTYGNAME: c_ulong = 0x40807453;
pub const TCP_KEEPALIVE = 0x10;
pub const TCP_KEEPINTVL = 0x101;
pub const TCP_KEEPCNT = 0x102;
/// Seconds of unacknowledged retransmission before the connection drops.
pub const TCP_RXT_CONNDROPTIME = 0x80;

/// libSystem, under its own names (the functions below take std.os.linux's).
const lib = struct {
    pub extern "c" fn __error() *c_int;
    pub extern "c" fn read(fd: fd_t, buf: [*]u8, n: usize) isize;
    pub extern "c" fn write(fd: fd_t, buf: [*]const u8, n: usize) isize;
    pub extern "c" fn close(fd: fd_t) c_int;
    pub extern "c" fn poll(fds: [*]pollfd, n: c_uint, timeout: c_int) c_int;
    pub extern "c" fn socket(domain: c_int, ty: c_int, proto: c_int) c_int;
    pub extern "c" fn connect(fd: fd_t, addr: *const anyopaque, len: socklen_t) c_int;
    pub extern "c" fn getsockopt(fd: fd_t, level: c_int, name: c_int, val: *anyopaque, len: *socklen_t) c_int;
    pub extern "c" fn setsockopt(fd: fd_t, level: c_int, name: c_int, val: *const anyopaque, len: socklen_t) c_int;
    pub extern "c" fn shutdown(fd: fd_t, how: c_int) c_int;
    pub extern "c" fn bind(fd: fd_t, addr: *const anyopaque, len: socklen_t) c_int;
    pub extern "c" fn listen(fd: fd_t, backlog: c_int) c_int;
    pub extern "c" fn accept(fd: fd_t, addr: ?*anyopaque, len: ?*socklen_t) c_int;
    pub extern "c" fn unlink(path: [*:0]const u8) c_int;
    pub extern "c" fn getpid() pid_t;
    pub extern "c" fn open(path: [*:0]const u8, flags: c_int, ...) c_int;
    pub extern "c" fn mkdir(path: [*:0]const u8, mode: mode_t) c_int;
    pub extern "c" fn access(path: [*:0]const u8, mode: c_int) c_int;
    pub extern "c" fn chown(path: [*:0]const u8, uid: c.uid_t, gid: c.gid_t) c_int;
    pub extern "c" fn ftruncate(fd: fd_t, len: i64) c_int;
    pub extern "c" fn fsync(fd: fd_t) c_int;
    pub extern "c" fn rename(old: [*:0]const u8, new: [*:0]const u8) c_int;
    pub extern "c" fn pread(fd: fd_t, buf: [*]u8, n: usize, off: i64) isize;
    pub extern "c" fn pwrite(fd: fd_t, buf: [*]const u8, n: usize, off: i64) isize;
    pub extern "c" fn fcntl(fd: fd_t, cmd: c_int, ...) c_int;
    pub extern "c" fn pipe(fds: *[2]fd_t) c_int;
    pub extern "c" fn fstat(fd: fd_t, st: *c.Stat) c_int;
    pub extern "c" fn lstat(path: [*:0]const u8, st: *c.Stat) c_int;
    pub extern "c" fn statfs(path: [*:0]const u8, st: *Statfs) c_int;
    pub extern "c" fn waitpid(pid: pid_t, status: *c_int, options: c_int) pid_t;
    pub extern "c" fn realpath(path: [*:0]const u8, resolved: [*]u8) ?[*:0]u8;
    pub extern "c" fn ioctl(fd: fd_t, request: c_ulong, ...) c_int;
    pub extern "c" fn kill(pid: pid_t, sig: c_int) c_int;
    pub extern "c" fn geteuid() c.uid_t;
    pub extern "c" fn sysctlbyname(name: [*:0]const u8, old: ?*anyopaque, oldlen: ?*usize, new: ?*anyopaque, newlen: usize) c_int;
};

pub const realpath = lib.realpath;
pub const ioctl = lib.ioctl;
pub const kill = lib.kill;
pub const geteuid = lib.geteuid;
pub const sysctlbyname = lib.sysctlbyname;

fn ret(rc: anytype) usize {
    if (rc == -1) return @bitCast(-@as(isize, lib.__error().*));
    return @intCast(rc);
}

pub fn errno(rc: usize) E {
    const s: isize = @bitCast(rc);
    return if (s < 0 and s > -4096) @enumFromInt(@as(u16, @intCast(-s))) else .SUCCESS;
}

pub fn read(fd: fd_t, buf: [*]u8, count: usize) usize {
    return ret(lib.read(fd, buf, count));
}
pub fn write(fd: fd_t, buf: [*]const u8, count: usize) usize {
    return ret(lib.write(fd, buf, count));
}
pub fn close(fd: fd_t) usize {
    return ret(lib.close(fd));
}
pub fn poll(fds: [*]pollfd, n: usize, timeout: i32) usize {
    return ret(lib.poll(fds, @intCast(n), timeout));
}

pub fn socket(domain: u32, socket_type: u32, protocol: u32) usize {
    const flags = SOCK.CLOEXEC | SOCK.NONBLOCK;
    const rc = ret(lib.socket(@intCast(domain), @intCast(socket_type & ~@as(u32, flags)), @intCast(protocol)));
    if (errno(rc) != .SUCCESS) return rc;
    const fd: fd_t = @intCast(rc);
    // Created before another thread's posix_spawn could see it: kwnode spawns
    // with POSIX_SPAWN_CLOEXEC_DEFAULT anyway.
    if (socket_type & SOCK.CLOEXEC != 0) _ = lib.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    if (socket_type & SOCK.NONBLOCK != 0) setNonblock(fd);
    const one: c_int = 1;
    _ = lib.setsockopt(fd, SOL.SOCKET, SO.NOSIGPIPE, &one, @sizeOf(c_int));
    return rc;
}
pub fn connect(fd: fd_t, addr: *const anyopaque, len: socklen_t) usize {
    return ret(lib.connect(fd, addr, len));
}
pub fn getsockopt(fd: fd_t, level: i32, optname: u32, optval: [*]u8, optlen: *socklen_t) usize {
    return ret(lib.getsockopt(fd, level, @intCast(optname), optval, optlen));
}
pub fn setsockopt(fd: fd_t, level: i32, optname: u32, optval: [*]const u8, optlen: socklen_t) usize {
    return ret(lib.setsockopt(fd, level, @intCast(optname), optval, optlen));
}
pub fn shutdown(fd: fd_t, how: i32) usize {
    return ret(lib.shutdown(fd, how));
}
pub fn bind(fd: fd_t, addr: *const sockaddr, len: socklen_t) usize {
    return ret(lib.bind(fd, addr, len));
}
pub fn listen(fd: fd_t, backlog: u32) usize {
    return ret(lib.listen(fd, @intCast(backlog)));
}
pub fn accept(fd: fd_t, addr: ?*sockaddr, len: ?*socklen_t) usize {
    const rc = ret(lib.accept(fd, addr, len));
    if (errno(rc) == .SUCCESS) _ = lib.fcntl(@intCast(rc), c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    return rc;
}
pub fn unlink(path: [*:0]const u8) usize {
    return ret(lib.unlink(path));
}
pub fn getpid() pid_t {
    return lib.getpid();
}
pub fn open(path: [*:0]const u8, flags: O, perm: mode_t) usize {
    return ret(lib.open(path, @bitCast(flags), @as(c_uint, perm)));
}
pub fn mkdir(path: [*:0]const u8, mode: mode_t) usize {
    return ret(lib.mkdir(path, mode));
}
pub fn access(path: [*:0]const u8, mode: u32) usize {
    return ret(lib.access(path, @intCast(mode)));
}
pub fn chown(path: [*:0]const u8, owner: c.uid_t, group: c.gid_t) usize {
    return ret(lib.chown(path, owner, group));
}
pub fn ftruncate(fd: fd_t, length: i64) usize {
    return ret(lib.ftruncate(fd, length));
}
pub fn fsync(fd: fd_t) usize {
    return ret(lib.fsync(fd));
}
/// F_FULLFSYNC (fsync leaves the data in the drive's cache on macOS), or
/// fsync where the file system has no F_FULLFSYNC.
pub fn fdatasync(fd: fd_t) usize {
    if (lib.fcntl(fd, F_FULLFSYNC) == 0) return 0;
    return ret(lib.fsync(fd));
}
pub fn rename(old: [*:0]const u8, new: [*:0]const u8) usize {
    return ret(lib.rename(old, new));
}
pub fn pread(fd: fd_t, buf: [*]u8, count: usize, offset: i64) usize {
    return ret(lib.pread(fd, buf, count, offset));
}
pub fn pwrite(fd: fd_t, buf: [*]const u8, count: usize, offset: i64) usize {
    return ret(lib.pwrite(fd, buf, count, offset));
}

pub fn setNonblock(fd: fd_t) void {
    const fl = lib.fcntl(fd, c.F.GETFL);
    if (fl >= 0) _ = lib.fcntl(fd, c.F.SETFL, fl | @as(c_int, @bitCast(O{ .NONBLOCK = true })));
}

pub fn setCloexec(fd: fd_t) void {
    _ = lib.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
}

/// A pipe, both ends close-on-exec and the write end non-blocking; the read
/// end too unless `blocking`.
pub fn pipe2(blocking: bool) error{SystemCall}![2]fd_t {
    var p: [2]fd_t = undefined;
    if (lib.pipe(&p) != 0) return error.SystemCall;
    for (p) |fd| setCloexec(fd);
    if (!blocking) setNonblock(p[0]);
    return p;
}

/// os.Wake's pipe: its write end never blocks.
pub fn wakePipe(blocking: bool) error{SystemCall}![2]fd_t {
    const p = try pipe2(blocking);
    setNonblock(p[1]);
    return p;
}

// --- files and file systems -------------------------------------------------------

pub const FileInfo = struct { size: u64, blocks: u64, mtime_ns: i128 };

pub fn fileInfo(fd: fd_t) error{SystemCall}!FileInfo {
    var st: c.Stat = undefined;
    if (lib.fstat(fd, &st) != 0) return error.SystemCall;
    const m = st.mtimespec;
    return .{ .size = @intCast(st.size), .blocks = @intCast(st.blocks), .mtime_ns = @as(i128, m.sec) * std.time.ns_per_s + m.nsec };
}

/// Whether `path` names anything (a dangling symlink too).
pub fn exists(path: [*:0]const u8) bool {
    var st: c.Stat = undefined;
    return lib.lstat(path, &st) == 0;
}

/// struct statfs (64-bit inodes, as on every arm64 Mac).
const Statfs = extern struct {
    bsize: u32,
    iosize: i32,
    blocks: u64,
    bfree: u64,
    bavail: u64,
    files: u64,
    ffree: u64,
    fsid: [2]i32,
    owner: c.uid_t,
    type: u32,
    flags: u32,
    fssubtype: u32,
    fstypename: [16]u8,
    mntonname: [1024]u8,
    mntfromname: [1024]u8,
    flags_ext: u32,
    reserved: [7]u32,
};

/// The file system's size and use in bytes (`df`'s).
pub fn fsUsage(path: [*:0]const u8) ?struct { size: u64, used: u64 } {
    var sf: Statfs = undefined;
    if (lib.statfs(path, &sf) != 0) return null;
    return .{ .size = sf.blocks * sf.bsize, .used = (sf.blocks - sf.bfree) * sf.bsize };
}

const fpunchhole_t = extern struct { flags: u32 = 0, reserved: u32 = 0, offset: i64, length: i64 };

/// Frees [off, off + len) of `fd`'s blocks (it reads zeros there); NOTSUP
/// where the file system has no holes.
pub fn punchHole(fd: fd_t, off: u64, len: u64) E {
    var ph: fpunchhole_t = .{ .offset = @intCast(off), .length = @intCast(len) };
    return errno(ret(lib.fcntl(fd, F_PUNCHHOLE, &ph)));
}

/// The wait status of `pid` (blocks until it exits).
pub fn waitExit(pid: pid_t) u32 {
    var s: c_int = 0;
    while (lib.waitpid(pid, &s, 0) < 0) {
        if (lib.__error().* != @intFromEnum(E.INTR)) return 0;
    }
    return @bitCast(s);
}

/// Runs `argv` (an absolute path first) to its end with `env`; its wait status.
pub fn runWait(argv: [*:null]const ?[*:0]const u8, env: [*:null]const ?[*:0]const u8) error{Spawn}!u32 {
    var pid: pid_t = 0;
    if (c.posix_spawn(&pid, argv[0].?, null, null, argv, env) != 0) return error.Spawn;
    return waitExit(pid);
}

// --- signals ------------------------------------------------------------------------

/// Linux's signal numbers (the wire's) on macOS (0: none such here).
const from_linux = [32]u8{
    0, 1, 2, 3, 4, 5, 6, 10, 8, 9, 30, 11, 31, 13, 14, 15, // HUP..TERM; BUS 7, USR1 10, USR2 12
    0, 20, 19, 17, 18, 21, 22, 16, 24, 25, 26, 27, 28, 23, 0, 12, // STKFLT, CHLD, CONT, STOP, TSTP, ..., URG, ..., IO, PWR, SYS
};

/// Linux signal `n` as macOS's; null if macOS has none.
pub fn sigFromLinux(n: u8) ?c_int {
    if (n >= from_linux.len or from_linux[n] == 0) return null;
    return from_linux[n];
}

/// macOS signal `n` as Linux's (itself if Linux has none: EMT, INFO).
pub fn sigToLinux(n: u8) u8 {
    for (from_linux, 0..) |d, l| if (d == n and n != 0) return @intCast(l);
    return n;
}

test "holes punched read as zeros and free their blocks" {
    var name_buf: [64]u8 = undefined;
    const name = try std.fmt.bufPrintZ(&name_buf, "/tmp/kwnode-punch-{d}", .{getpid()});
    const fd: fd_t = @intCast(open(name, .{ .ACCMODE = .RDWR, .CREAT = true, .TRUNC = true }, 0o600));
    defer _ = unlink(name);
    defer _ = close(fd);
    const data: [256 << 10]u8 = @splat(0x5a);
    try std.testing.expectEqual(data.len, pwrite(fd, &data, data.len, 0));
    _ = fsync(fd);
    const before = try fileInfo(fd);
    try std.testing.expectEqual(E.SUCCESS, punchHole(fd, 64 << 10, 128 << 10));
    const after = try fileInfo(fd);
    try std.testing.expectEqual(before.size, after.size);
    try std.testing.expect(after.blocks < before.blocks);
    var back: [4096]u8 = undefined;
    try std.testing.expectEqual(back.len, pread(fd, &back, back.len, 100 << 10));
    try std.testing.expect(std.mem.allEqual(u8, &back, 0));
    try std.testing.expectEqual(back.len, pread(fd, &back, back.len, 200 << 10));
    try std.testing.expect(std.mem.allEqual(u8, &back, 0x5a));
}

test "signal numbers both ways" {
    try std.testing.expectEqual(@as(?c_int, 30), sigFromLinux(10));
    try std.testing.expectEqual(@as(?c_int, 20), sigFromLinux(17));
    try std.testing.expectEqual(@as(?c_int, null), sigFromLinux(16));
    for (1..32) |l| if (sigFromLinux(@intCast(l))) |d| try std.testing.expectEqual(@as(u8, @intCast(l)), sigToLinux(@intCast(d)));
    try std.testing.expectEqual(@as(u8, 15), sigToLinux(15));
    try std.testing.expectEqual(@as(u8, 7), sigToLinux(10));
}
