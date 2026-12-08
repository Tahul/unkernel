// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! The system calls kwnode's portable code makes, under std.os.linux's names
//! and conventions on every platform: a call returns a usize, -errno on
//! failure, read by `errno(rc)`. On Linux these are std.os.linux's own
//! (no libc: the static binary is unchanged); on macOS libSystem's
//! (os_darwin.zig). Linux-only designs (the bwrap sandbox, inotify, statx,
//! the exports) call std.os.linux directly; values on the wire (signal
//! numbers, wait statuses, errnos in VDONE) are Linux's on every platform.
//!
//! Any thread.

const std = @import("std");
const builtin = @import("builtin");

pub const is_linux = builtin.os.tag == .linux;
pub const is_darwin = builtin.os.tag.isDarwin();

const sys = if (is_linux) std.os.linux else @import("os_darwin.zig");

pub const fd_t = sys.fd_t;
pub const pid_t = sys.pid_t;
pub const socklen_t = sys.socklen_t;
pub const E = sys.E;
pub const O = sys.O;
pub const AF = sys.AF;
/// SOCK.CLOEXEC and SOCK.NONBLOCK work in `socket` everywhere.
pub const SOCK = sys.SOCK;
pub const SOL = sys.SOL;
pub const SO = sys.SO;
pub const SHUT = sys.SHUT;
pub const IPPROTO = sys.IPPROTO;
pub const POLL = sys.POLL;
pub const pollfd = sys.pollfd;
pub const sockaddr = sys.sockaddr;
pub const F_OK = sys.F_OK;
pub const X_OK = sys.X_OK;

pub const errno = sys.errno;
pub const read = sys.read;
pub const write = sys.write;
pub const close = sys.close;
pub const poll = sys.poll;
pub const socket = sys.socket;
pub const connect = sys.connect;
pub const getsockopt = sys.getsockopt;
pub const setsockopt = sys.setsockopt;
pub const shutdown = sys.shutdown;
pub const bind = sys.bind;
pub const listen = sys.listen;
pub const accept = sys.accept;
pub const unlink = sys.unlink;
pub const getpid = sys.getpid;
pub const open = sys.open;
pub const mkdir = sys.mkdir;
pub const access = sys.access;
pub const chown = sys.chown;
pub const ftruncate = sys.ftruncate;
pub const fsync = sys.fsync;
/// On macOS F_FULLFSYNC: the data on the medium, not in the drive's cache.
pub const fdatasync = sys.fdatasync;
pub const rename = sys.rename;
pub const pread = sys.pread;
pub const pwrite = sys.pwrite;

/// A stream thread's wake-up: readable once poked, until drained. An
/// eventfd on Linux, a pipe on macOS (no eventfd there).
pub const Wake = struct {
    /// Polled and read.
    rd: fd_t,
    /// Written (the same descriptor on Linux).
    wr: fd_t,

    /// `blocking`: `wait` blocks until a poke; else reads never block.
    pub fn init(blocking: bool) error{SystemCall}!Wake {
        if (is_linux) {
            const linux = std.os.linux;
            const rc = linux.eventfd(0, linux.EFD.CLOEXEC | @as(u32, if (blocking) 0 else linux.EFD.NONBLOCK));
            if (linux.errno(rc) != .SUCCESS) return error.SystemCall;
            return .{ .rd = @intCast(rc), .wr = @intCast(rc) };
        }
        const p = try sys.wakePipe(blocking);
        return .{ .rd = p[0], .wr = p[1] };
    }

    pub fn deinit(w: Wake) void {
        _ = close(w.rd);
        if (w.wr != w.rd) _ = close(w.wr);
    }

    /// Never blocks (a full pipe is poked already).
    pub fn poke(w: Wake) void {
        const one: u64 = 1;
        _ = write(w.wr, std.mem.asBytes(&one), if (is_linux) 8 else 1);
    }

    /// Takes the pokes so far (a non-blocking Wake).
    pub fn drain(w: Wake) void {
        var c: [64]u8 = undefined;
        if (is_linux) {
            _ = read(w.rd, &c, 8);
            return;
        }
        while (read(w.rd, &c, c.len) == c.len) {}
    }

    /// Blocks until poked (a blocking Wake).
    pub fn wait(w: Wake) void {
        var c: [8]u8 = undefined;
        while (errno(read(w.rd, &c, if (is_linux) 8 else 1)) == .INTR) {}
    }
};

test "a Wake: poked, polled, drained" {
    const w = try Wake.init(false);
    defer w.deinit();
    var pfd = [1]pollfd{.{ .fd = w.rd, .events = POLL.IN, .revents = 0 }};
    try std.testing.expectEqual(0, poll(&pfd, 1, 0));
    w.poke();
    w.poke();
    try std.testing.expectEqual(1, poll(&pfd, 1, 0));
    w.drain();
    try std.testing.expectEqual(0, poll(&pfd, 1, 0));
    var b: [8]u8 = undefined;
    try std.testing.expectEqual(E.AGAIN, errno(read(w.rd, &b, 8)));
}

test "errors come back as -errno" {
    var b: [1]u8 = undefined;
    try std.testing.expectEqual(E.BADF, errno(read(-1, &b, 1)));
    try std.testing.expectEqual(E.NOENT, errno(open("/nonexistent/kwnode", .{ .ACCMODE = .RDONLY }, 0)));
    const fd = socket(AF.UNIX, SOCK.STREAM | SOCK.CLOEXEC | SOCK.NONBLOCK, 0);
    try std.testing.expectEqual(E.SUCCESS, errno(fd));
    _ = close(@intCast(fd));
}
