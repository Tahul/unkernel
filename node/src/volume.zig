// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! Volumes (node/PROTOCOL.md, Volumes; node/README.md, Volumes): storage
//! that guests mount.
//!
//! A block volume is the image DIR/NAME.img (sparse, ext4, made here with
//! mkfs.ext4 the first time; on macOS with e2fsprogs' mke2fs if it is
//! installed, else left blank for the guest to format, `unformatted` in its
//! state) and its state DIR/NAME.meta: the image's id, the generation, the
//! last claimant and the claim. One client claims it at a time; its reads
//! and writes run on the I/O pool (`Pool`), many at once, answered as each
//! ends. A shared volume is a directory the node's NFS server exports
//! (/etc/exports.d/kwnode-NAME.exports, NAME the node's, written at start;
//! on macOS, where kwnode is not root, /etc/exports as node/macos/install.sh
//! wrote it, checked at start); a Watcher tells WATCH streams of its
//! changes (inotify; FSEvents on macOS, fsevents.zig).
//!
//! Threads: `setup` on the main thread before any other starts (it forks
//! mkfs and exportfs). Claims under each Volume's mutex, from session
//! threads. The pool's threads do the I/O and send the answers; a session
//! counts its requests in flight and waits for none before it ends.

const std = @import("std");
/// The Linux-only parts (statx, statfs, fallocate, inotify, fork), and the
/// errnos on the wire.
const linux = std.os.linux;
const os = @import("os.zig");
const darwin = @import("os_darwin.zig");
const fsevents = @import("fsevents.zig");
const config = @import("config.zig");
const proto = @import("proto.zig");
const pack = @import("pack.zig");
const exec = @import("exec.zig");
const sys = @import("sys.zig").sys;
const log = @import("log.zig").log;

/// A claim outlives its last connection this long (a reconnection resumes it).
pub const grace_ns: i96 = 60 * std.time.ns_per_s;
/// The largest read or write.
pub const max_io: u32 = 4 << 20;
const pool_threads = 8;

pub const Volume = struct {
    cfg: config.Volume,
    /// Its handle on the wire: its index.
    index: u16,
    // Block volumes:
    fd: os.fd_t = -1,
    size: u64 = 0,
    meta_path: [:0]const u8 = "",
    mutex: std.Io.Mutex = .init,
    image: u64 = 0,
    generation: u64 = 0,
    /// The last client that claimed it.
    writer: u64 = 0,
    /// The claim: its key (0: none), claimant, name shown to others,
    /// connections that hold it, and when it lapses once none does.
    key: u64 = 0,
    client: u64 = 0,
    holder: [64]u8 = undefined,
    holder_len: u8 = 0,
    conns: u32 = 0,
    expires: i96 = 0,
    /// The image's mtime when no claim was writing it (ns): another at the
    /// next claim means something else changed it (a cache of it is stale).
    quiet_mtime: i128 = 0,
    /// Made blank, for the guest to format (macOS without mke2fs).
    unformatted: bool = false,
    // Shared volumes:
    watcher: ?*Watcher = null,

    pub fn holderName(v: *const Volume) []const u8 {
        return v.holder[0..v.holder_len];
    }
};

pub const Store = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    vols: []Volume,
    pool: Pool,

    pub fn find(st: *Store, name: []const u8) ?*Volume {
        for (st.vols) |*v| if (std.mem.eql(u8, v.cfg.name, name)) return v;
        return null;
    }

    pub fn at(st: *Store, handle: u16) ?*Volume {
        return if (handle < st.vols.len) &st.vols[handle] else null;
    }

    /// Whether `v`'s claim is live at `now`.
    fn live(v: *const Volume, now: i96) bool {
        return v.key != 0 and (v.conns != 0 or now < v.expires);
    }

    pub const Claimed = struct { key: u64, size: u64, image: u64, generation: u64 };

    /// Claims block volume `v` for `client` (`key` 0: a new claim; else a
    /// reconnection's). error.Held: another key holds it (its holder in `held`).
    pub fn claim(st: *Store, v: *Volume, client: u64, key: u64, holder: []const u8, held: *[64]u8) !Claimed {
        v.mutex.lockUncancelable(st.io);
        defer v.mutex.unlock(st.io);
        const now = std.Io.Clock.awake.now(st.io).toNanoseconds();
        if (live(v, now)) {
            if (key == v.key) {
                v.conns += 1;
                return .{ .key = v.key, .size = v.size, .image = v.image, .generation = v.generation };
            }
            // The same client back while no connection holds it (its page
            // reloaded, its process ended before it released): a new claim.
            if (v.conns != 0 or client != v.client) {
                @memcpy(held[0..v.holder_len], v.holderName());
                @memset(held[v.holder_len..], 0);
                return error.Held;
            }
        }
        // Changed outside kwnode since the last claim (by hand, a program on
        // this machine): no client's cache of it holds.
        const mtime = fileMtime(v.fd) catch v.quiet_mtime;
        if (mtime != v.quiet_mtime) {
            log("volume {s}: its image changed outside kwnode: caches of it are dropped", .{v.cfg.name});
            v.generation += 1;
            v.writer = 0;
            v.quiet_mtime = mtime;
        }
        v.key = randomNonZero(st.io);
        v.client = client;
        v.holder_len = @intCast(@min(holder.len, v.holder.len));
        @memcpy(v.holder[0..v.holder_len], holder[0..v.holder_len]);
        v.conns = 1;
        if (client != v.writer) {
            v.generation += 1;
            v.writer = client;
        }
        saveMeta(v) catch |e| log("volume {s}: cannot save its state: {s}", .{ v.cfg.name, @errorName(e) });
        return .{ .key = v.key, .size = v.size, .image = v.image, .generation = v.generation };
    }

    /// A connection that held `key` on `v` is gone: the claim lapses `grace_ns` after the last.
    pub fn drop(st: *Store, v: *Volume, key: u64) void {
        v.mutex.lockUncancelable(st.io);
        defer v.mutex.unlock(st.io);
        if (v.key != key or v.conns == 0) return;
        v.conns -= 1;
        if (v.conns == 0) {
            v.expires = std.Io.Clock.awake.now(st.io).toNanoseconds() + grace_ns;
            v.quiet_mtime = fileMtime(v.fd) catch v.quiet_mtime;
            saveMeta(v) catch {};
        }
    }

    /// RELEASE: the claim ends at once.
    pub fn release(st: *Store, v: *Volume, key: u64) void {
        v.mutex.lockUncancelable(st.io);
        defer v.mutex.unlock(st.io);
        if (v.key != key) return;
        v.key = 0;
        v.conns = 0;
        v.holder_len = 0;
        v.quiet_mtime = fileMtime(v.fd) catch v.quiet_mtime;
        saveMeta(v) catch {};
    }

    /// Whether `key` holds `v` now (an I/O request's check).
    pub fn holds(st: *Store, v: *Volume, key: u64) bool {
        v.mutex.lockUncancelable(st.io);
        defer v.mutex.unlock(st.io);
        return key != 0 and v.key == key;
    }

    /// The holder of `v` now, in `buf` (empty: free).
    pub fn holderNow(st: *Store, v: *Volume, buf: *[64]u8) []const u8 {
        v.mutex.lockUncancelable(st.io);
        defer v.mutex.unlock(st.io);
        if (!live(v, std.Io.Clock.awake.now(st.io).toNanoseconds())) return "";
        @memcpy(buf[0..v.holder_len], v.holderName());
        return buf[0..v.holder_len];
    }

    /// Size and use: a block volume's image, a shared one's file system.
    pub fn usage(_: *Store, v: *Volume) struct { size: u64, used: u64 } {
        if (v.cfg.block) {
            return .{ .size = v.size, .used = (fileStat(v.fd, .blocks) catch 0) * 512 };
        }
        var dirz: [std.fs.max_path_bytes:0]u8 = undefined;
        const p = std.fmt.bufPrintZ(&dirz, "{s}", .{v.cfg.dir}) catch return .{ .size = 0, .used = 0 };
        if (os.is_darwin) {
            const u = darwin.fsUsage(p.ptr) orelse return .{ .size = 0, .used = 0 };
            return .{ .size = u.size, .used = u.used };
        }
        var sf: StatFs = undefined;
        if (linux.errno(linux.syscall2(.statfs, @intFromPtr(p.ptr), @intFromPtr(&sf))) != .SUCCESS) return .{ .size = 0, .used = 0 };
        const unit: u64 = @intCast(sf.frsize);
        return .{ .size = sf.blocks * unit, .used = (sf.blocks - sf.bfree) * unit };
    }
};

/// struct statfs (64-bit Linux).
const StatFs = extern struct {
    type: i64,
    bsize: i64,
    blocks: u64,
    bfree: u64,
    bavail: u64,
    files: u64,
    ffree: u64,
    fsid: [2]i32,
    namelen: i64,
    frsize: i64,
    flags: i64,
    spare: [4]i64,
};

/// `fd`'s modification time in ns (statx).
fn fileMtime(fd: os.fd_t) !i128 {
    if (os.is_darwin) return (try darwin.fileInfo(fd)).mtime_ns;
    var sx: linux.Statx = undefined;
    _ = try sys(linux.statx(fd, "", linux.AT.EMPTY_PATH, .{ .MTIME = true }, &sx));
    return @as(i128, sx.mtime.sec) * std.time.ns_per_s + sx.mtime.nsec;
}

/// `fd`'s size or blocks (statx).
fn fileStat(fd: os.fd_t, comptime what: enum { size, blocks }) !u64 {
    if (os.is_darwin) {
        const i = try darwin.fileInfo(fd);
        return if (what == .size) i.size else i.blocks;
    }
    var sx: linux.Statx = undefined;
    _ = try sys(linux.statx(fd, "", linux.AT.EMPTY_PATH, .{ .SIZE = what == .size, .BLOCKS = what == .blocks }, &sx));
    return if (what == .size) sx.size else sx.blocks;
}

fn randomNonZero(io: std.Io) u64 {
    while (true) {
        var b: [8]u8 = undefined;
        io.random(&b);
        const k = std.mem.readInt(u64, &b, .little);
        if (k != 0) return k;
    }
}

// --- setup ----------------------------------------------------------------------

/// Makes every volume ready: block images made, grown and opened, their
/// state read (claims from before this start lapse `grace_ns` after it);
/// shared directories made and exported; the I/O pool started.
pub fn setup(io: std.Io, gpa: std.mem.Allocator, arena: std.mem.Allocator, cfg: *const config.Config, kwuser: ?[2]u32) !*Store {
    const st = try arena.create(Store);
    st.* = .{ .io = io, .gpa = gpa, .vols = try arena.alloc(Volume, cfg.volumes.len), .pool = .{} };
    var shared = false;
    for (cfg.volumes, st.vols, 0..) |c, *v, i| {
        v.* = .{ .cfg = c, .index = @intCast(i) };
        if (c.block) try setupBlock(io, arena, v) else {
            try setupShared(io, arena, v, kwuser);
            shared = true;
        }
    }
    if (shared) {
        if (os.is_darwin) checkExports(io, arena, cfg) else try writeExports(io, arena, cfg, kwuser);
    }
    if (cfg.volumes.len != 0) try st.pool.start(io, gpa, st);
    return st;
}

fn mkdirs(path: []const u8) !void {
    var buf: [std.fs.max_path_bytes:0]u8 = undefined;
    var i: usize = 1;
    while (i <= path.len) : (i += 1) {
        if (i != path.len and path[i] != '/') continue;
        const p = try std.fmt.bufPrintZ(&buf, "{s}", .{path[0..i]});
        switch (os.errno(os.mkdir(p.ptr, 0o755))) {
            .SUCCESS, .EXIST => {},
            else => return error.Mkdir,
        }
    }
}

fn setupBlock(io: std.Io, arena: std.mem.Allocator, v: *Volume) !void {
    const c = v.cfg;
    try mkdirs(c.dir);
    const img = try std.fmt.allocPrintSentinel(arena, "{s}/{s}.img", .{ c.dir, c.name }, 0);
    v.meta_path = try std.fmt.allocPrintSentinel(arena, "{s}/{s}.meta", .{ c.dir, c.name }, 0);
    var fresh = false;
    const fd_rc = os.open(img.ptr, .{ .ACCMODE = .RDWR, .CLOEXEC = true }, 0);
    v.fd = if (os.errno(fd_rc) == .SUCCESS) @intCast(fd_rc) else blk: {
        if (os.errno(fd_rc) != .NOENT) return error.CannotOpenImage;
        const fd: os.fd_t = @intCast(try sys(os.open(img.ptr, .{ .ACCMODE = .RDWR, .CREAT = true, .EXCL = true, .CLOEXEC = true }, 0o600)));
        _ = try sys(os.ftruncate(fd, @intCast(c.size)));
        fresh = true;
        break :blk fd;
    };
    v.size = try fileStat(v.fd, .size);
    if (fresh) {
        const mkfs: ?[]const u8 = if (os.is_darwin) findMke2fs() else "/usr/sbin/mkfs.ext4";
        if (mkfs) |tool| {
            format(tool, c.name, img) catch |e| {
                _ = os.unlink(img.ptr);
                return e;
            };
            log("volume {s}: made {s} ({d} GiB, ext4)", .{ c.name, img, c.size >> 30 });
        } else {
            v.unformatted = true;
            log("volume {s}: made {s} ({d} GiB) blank: no mke2fs here (brew install e2fsprogs), the guest formats it", .{ c.name, img, c.size >> 30 });
        }
    } else if (c.size > v.size) {
        _ = try sys(os.ftruncate(v.fd, @intCast(c.size)));
        log("volume {s}: grown from {d} to {d} GiB (the guest grows its file system when it mounts it)", .{ c.name, v.size >> 30, c.size >> 30 });
        v.size = c.size;
    } else if (c.size < v.size) {
        log("volume {s}: size {d} GiB is below its image's {d} GiB: kept (shrinking is not supported)", .{ c.name, c.size >> 30, v.size >> 30 });
    }
    loadMeta(io, v, fresh) catch |e| return e;
    if (v.unformatted and !fresh) formatLater(v, img);
    // Claims from before this start: their clients may come back within the grace.
    v.expires = std.Io.Clock.awake.now(io).toNanoseconds() + grace_ns;
}

/// Formats image `img` as ext4 with `tool` (mkfs.ext4 or mke2fs), labelled
/// with the volume's name. Lazy: a terabyte is formatted in well under a
/// second; its inode tables and journal are zeroed by the guest's ext4
/// later, or never (the image is sparse: zeros cost nothing).
fn format(tool: []const u8, name: []const u8, img: []const u8) !void {
    var label: [16]u8 = undefined;
    const n = @min(name.len, label.len);
    @memcpy(label[0..n], name[0..n]);
    const opts = "lazy_itable_init=1,lazy_journal_init=1,nodiscard";
    if (std.mem.endsWith(u8, tool, "mke2fs"))
        try run(&.{ tool, "-q", "-F", "-t", "ext4", "-L", label[0..n], "-m", "0", "-E", opts, img })
    else
        try run(&.{ tool, "-q", "-F", "-L", label[0..n], "-m", "0", "-E", opts, img });
}

/// e2fsprogs' mke2fs on macOS (Homebrew's is keg-only: not in PATH), or null.
fn findMke2fs() ?[]const u8 {
    for ([_][:0]const u8{ "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs", "/usr/local/opt/e2fsprogs/sbin/mke2fs", "/opt/homebrew/sbin/mke2fs", "/usr/local/sbin/mke2fs", "/opt/local/sbin/mke2fs" }) |p| {
        if (os.access(p, os.X_OK) == 0) return p;
    }
    return null;
}

/// A blank image of an earlier start: formatted now if mke2fs is here and
/// the guest has not formatted it meanwhile (an ext2/3/4 superblock).
fn formatLater(v: *Volume, img: [:0]const u8) void {
    var sb: [2]u8 = undefined;
    // s_magic: 0xEF53 at byte 56 of the superblock, which starts at 1024.
    if (os.pread(v.fd, &sb, 2, 1024 + 56) == 2 and std.mem.readInt(u16, &sb, .little) == 0xef53) {
        v.unformatted = false;
    } else if (@as(?[]const u8, if (os.is_darwin) findMke2fs() else "/usr/sbin/mkfs.ext4")) |tool| {
        format(tool, v.cfg.name, img) catch return;
        v.unformatted = false;
        log("volume {s}: formatted {s} (ext4)", .{ v.cfg.name, img });
    } else return;
    saveMeta(v) catch {};
}

fn setupShared(io: std.Io, arena: std.mem.Allocator, v: *Volume, kwuser: ?[2]u32) !void {
    const dir = v.cfg.dir;
    var buf: [std.fs.max_path_bytes:0]u8 = undefined;
    const p = try std.fmt.bufPrintZ(&buf, "{s}", .{dir});
    const existed = os.errno(os.access(p.ptr, os.F_OK)) == .SUCCESS;
    try mkdirs(dir);
    // Guests write as kwuser (the export squashes every user to it).
    if (!existed) if (kwuser) |ids| {
        _ = os.chown(p.ptr, ids[0], ids[1]);
    };
    v.watcher = Watcher.start(io, arena, v) catch |e| blk: {
        log("volume {s}: no change notifications: {s}", .{ v.cfg.name, @errorName(e) });
        break :blk null;
    };
}

/// /etc/exports.d/kwnode-NAME.exports with every shared volume, for the
/// node's loopback (guests come through the `nfs` service), then `exportfs -ra`.
fn writeExports(io: std.Io, arena: std.mem.Allocator, cfg: *const config.Config, kwuser: ?[2]u32) !void {
    if (linux.access("/usr/sbin/exportfs", linux.X_OK) != 0) return error.NoNfsServer;
    const ids = kwuser orelse return error.NoKwuser;
    var text: std.ArrayList(u8) = .empty;
    try text.appendSlice(arena, "# Written by kwnode at its start (node/README.md, Volumes): its shared volumes.\n");
    for (cfg.volumes) |v| if (!v.block) {
        try text.print(arena, "{s} 127.0.0.1(rw,sync,no_subtree_check,all_squash,anonuid={d},anongid={d},insecure)\n", .{ v.dir, ids[0], ids[1] });
    };
    try mkdirs("/etc/exports.d");
    var name: [64]u8 = undefined;
    const n = @min(cfg.name.len, name.len);
    for (cfg.name[0..n], name[0..n]) |ch, *d| d.* = if (std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_') ch else '_';
    const file = try std.fmt.allocPrint(arena, "/etc/exports.d/kwnode-{s}.exports", .{name[0..n]});
    try std.Io.Dir.cwd().writeFile(io, .{ .sub_path = file, .data = text.items });
    try run(&.{ "/usr/sbin/exportfs", "-ra" });
}

/// macOS: kwnode is not root and leaves /etc/exports to node/macos/install.sh;
/// says how if a shared volume's directory is not exported there.
fn checkExports(io: std.Io, arena: std.mem.Allocator, cfg: *const config.Config) void {
    const text = std.Io.Dir.cwd().readFileAlloc(io, "/etc/exports", arena, .limited(1 << 20)) catch "";
    var missing: std.ArrayList(u8) = .empty;
    for (cfg.volumes) |v| if (!v.block and !exported(text, v.dir) and !exported(text, realPath(arena, v.dir) orelse v.dir)) {
        missing.print(arena, " {s}", .{v.dir}) catch return;
    };
    if (missing.items.len == 0) return;
    const pw = std.c.getpwuid(darwin.geteuid());
    const user = if (pw) |p| std.mem.span(p.name orelse "kwuser") else "kwuser";
    log("volumes:{s} not exported: guests cannot mount them until /etc/exports has the line \"{s} -mapall={s} 127.0.0.1\" and `sudo nfsd update` ran (node/macos/install.sh does both)", .{ missing.items, missing.items[1..], user });
}

/// `path` with its symlinks resolved (/tmp is /private/tmp on macOS), or null.
pub fn realPath(arena: std.mem.Allocator, path: []const u8) ?[:0]const u8 {
    var in: [std.fs.max_path_bytes:0]u8 = undefined;
    var out: [std.fs.max_path_bytes]u8 = undefined;
    const p = std.fmt.bufPrintZ(&in, "{s}", .{path}) catch return null;
    const r = darwin.realpath(p.ptr, &out) orelse return null;
    return arena.dupeZ(u8, std.mem.span(r)) catch null;
}

/// Whether /etc/exports' `text` exports `dir`: each line's directories
/// come before its first option or host; a line ending in `\` goes on.
fn exported(text: []const u8, dir: []const u8) bool {
    const want = std.mem.trimEnd(u8, dir, "/");
    var lines = std.mem.splitScalar(u8, text, '\n');
    // Still in the entry's directories (a continued line may hold more).
    var dirs = true;
    while (lines.next()) |raw| {
        const line = raw[0 .. std.mem.indexOfScalar(u8, raw, '#') orelse raw.len];
        var it = std.mem.tokenizeAny(u8, line, " \t\\");
        while (it.next()) |tok| {
            const path = std.mem.trim(u8, tok, "\"");
            if (path.len == 0 or path[0] != '/') dirs = false;
            if (dirs and std.mem.eql(u8, std.mem.trimEnd(u8, path, "/"), want)) return true;
        }
        if (!std.mem.endsWith(u8, std.mem.trimEnd(u8, line, " \t"), "\\")) dirs = true;
    }
    return false;
}

test "exported directories in /etc/exports" {
    const text =
        \\# kwnode
        \\/Users/kwuser/kw/a "/Users/kwuser/kw/b" \\
        \\  /Users/kwuser/kw/c -mapall=kwuser 127.0.0.1
        \\/srv/x -ro /srv/y
        \\#/srv/z -ro
    ;
    for ([_][]const u8{ "/Users/kwuser/kw/a", "/Users/kwuser/kw/b/", "/Users/kwuser/kw/c", "/srv/x" }) |d| try std.testing.expect(exported(text, d));
    for ([_][]const u8{ "/srv/y", "/srv/z", "/Users/kwuser/kw", "/Users" }) |d| try std.testing.expect(!exported(text, d));
}

/// Runs `argv` to its end (main thread, before other threads start); an error unless it exits 0.
fn run(argv: []const []const u8) !void {
    var buf: [16:null]?[*:0]const u8 = @splat(null);
    var strs: [16][std.fs.max_path_bytes:0]u8 = undefined;
    for (argv, 0..) |a, i| buf[i] = (try std.fmt.bufPrintZ(&strs[i], "{s}", .{a})).ptr;
    const envp = [_:null]?[*:0]const u8{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"};
    if (os.is_darwin) {
        const status = darwin.runWait(&buf, &envp) catch return error.Spawn;
        if (status != 0) {
            log("{s} failed (status {d})", .{ argv[0], status });
            return error.ToolFailed;
        }
        return;
    }
    const pid = linux.fork();
    if (linux.errno(pid) != .SUCCESS) return error.Fork;
    if (pid == 0) {
        _ = linux.execve(buf[0].?, @ptrCast(&buf), &envp);
        linux.exit_group(127);
    }
    var status: u32 = 0;
    _ = linux.waitpid(@intCast(pid), &status, 0);
    if (!linux.W.IFEXITED(status) or linux.W.EXITSTATUS(status) != 0) {
        log("{s} failed (status {d})", .{ argv[0], status });
        return error.ToolFailed;
    }
}

// --- state ----------------------------------------------------------------------

fn loadMeta(io: std.Io, v: *Volume, fresh: bool) !void {
    var buf: [512]u8 = undefined;
    const text = if (fresh) "" else std.Io.Dir.cwd().readFile(io, v.meta_path, &buf) catch "";
    const unformatted = v.unformatted;
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |line| {
        const eq = std.mem.indexOfScalar(u8, line, '=') orelse continue;
        const k = line[0..eq];
        const val = line[eq + 1 ..];
        if (std.mem.eql(u8, k, "holder")) {
            v.holder_len = @intCast(@min(val.len, v.holder.len));
            @memcpy(v.holder[0..v.holder_len], val[0..v.holder_len]);
            continue;
        }
        const n = std.fmt.parseInt(u64, val, 16) catch continue;
        if (std.mem.eql(u8, k, "image")) v.image = n;
        if (std.mem.eql(u8, k, "generation")) v.generation = n;
        if (std.mem.eql(u8, k, "writer")) v.writer = n;
        if (std.mem.eql(u8, k, "key")) v.key = n;
        if (std.mem.eql(u8, k, "client")) v.client = n;
        if (std.mem.eql(u8, k, "mtime")) v.quiet_mtime = n;
        if (std.mem.eql(u8, k, "unformatted")) v.unformatted = n != 0;
    }
    // Changed while kwnode was not running: the next claim sees it (claim()).
    if (fresh or v.quiet_mtime == 0) v.quiet_mtime = fileMtime(v.fd) catch 0;
    if (v.image == 0) {
        // A new image, or one from before its state was kept: a new identity.
        v.image = randomNonZero(io);
        v.generation = 1;
        v.writer = 0;
        v.unformatted = unformatted;
        try saveMeta(v);
    }
}

/// DIR/NAME.meta, replaced atomically (written, synced, renamed).
fn saveMeta(v: *Volume) !void {
    var buf: [512]u8 = undefined;
    const text = try std.fmt.bufPrint(&buf, "image={x}\ngeneration={x}\nwriter={x}\nkey={x}\nclient={x}\nmtime={x}\nholder={s}\n{s}", .{ v.image, v.generation, v.writer, v.key, v.client, @as(u64, @intCast(@max(v.quiet_mtime, 0))), v.holderName(), if (v.unformatted) "unformatted=1\n" else "" });
    var tmp_buf: [std.fs.max_path_bytes:0]u8 = undefined;
    const tmp = try std.fmt.bufPrintZ(&tmp_buf, "{s}.tmp", .{v.meta_path});
    const fd: os.fd_t = @intCast(try sys(os.open(tmp.ptr, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true }, 0o600)));
    defer _ = os.close(fd);
    var at: usize = 0;
    while (at < text.len) at += try sys(os.write(fd, text[at..].ptr, text.len - at));
    _ = try sys(os.fsync(fd));
    _ = try sys(os.rename(tmp.ptr, v.meta_path.ptr));
}

// --- I/O ------------------------------------------------------------------------

pub const Op = enum { read, write, flush, discard };

/// A request for the pool: its answer goes to `sink`, and `inflight` (the
/// session's) counts it until it is sent.
pub const Job = struct {
    op: Op,
    id: u32,
    vol: *Volume,
    off: u64,
    len: u64,
    deflate: bool,
    /// A write's packed body (owned by the job).
    body: []u8 = &.{},
    sink: exec.Sink,
    inflight: *std.atomic.Value(u32),
    next: ?*Job = null,
};

pub const Pool = struct {
    io: std.Io = undefined,
    gpa: std.mem.Allocator = undefined,
    mutex: std.Io.Mutex = .init,
    head: ?*Job = null,
    tail: ?*Job = null,
    /// Bumped at each push (the threads' futex word).
    seq: std.atomic.Value(u32) = .init(0),

    fn start(p: *Pool, io: std.Io, gpa: std.mem.Allocator, st: *Store) !void {
        p.io = io;
        p.gpa = gpa;
        _ = st;
        for (0..pool_threads) |_| (try std.Thread.spawn(.{}, worker, .{p})).detach();
    }

    /// Queues `j` (copied); its answer comes from a pool thread.
    pub fn submit(p: *Pool, j: Job) !void {
        const job = try p.gpa.create(Job);
        job.* = j;
        job.next = null;
        _ = j.inflight.fetchAdd(1, .acq_rel);
        p.mutex.lockUncancelable(p.io);
        if (p.tail) |t| t.next = job else p.head = job;
        p.tail = job;
        _ = p.seq.fetchAdd(1, .release);
        p.mutex.unlock(p.io);
        p.io.futexWake(u32, &p.seq.raw, 1);
    }

    fn take(p: *Pool) *Job {
        while (true) {
            p.mutex.lockUncancelable(p.io);
            if (p.head) |j| {
                p.head = j.next;
                if (p.head == null) p.tail = null;
                p.mutex.unlock(p.io);
                return j;
            }
            const seq = p.seq.load(.acquire);
            p.mutex.unlock(p.io);
            p.io.futexWaitUncancelable(u32, &p.seq.raw, seq);
        }
    }

    fn worker(p: *Pool) void {
        const gpa = p.gpa;
        var z: pack.Zip = .{};
        const buf = gpa.alignedAlloc(u8, .fromByteUnits(pack.page), max_io) catch return;
        var out: proto.Builder = .{ .gpa = gpa };
        while (true) {
            const j = p.take();
            doJob(gpa, j, buf, &z, &out);
            j.sink.send(j.sink.ctx, out.list.items) catch {};
            _ = j.inflight.fetchSub(1, .acq_rel);
            if (j.body.len != 0) gpa.free(j.body);
            gpa.destroy(j);
        }
    }
};

fn errno(e: anyerror) i32 {
    return -@as(i32, switch (e) {
        error.OutOfRange => @intFromEnum(linux.E.IO),
        error.BadData, error.Truncated, error.Unaligned => @intFromEnum(linux.E.INVAL),
        error.OutOfMemory => @intFromEnum(linux.E.NOMEM),
        else => @intFromEnum(linux.E.IO),
    });
}

/// Does `j` and leaves its answer (VDATA or VDONE) in `out`.
fn doJob(gpa: std.mem.Allocator, j: *Job, buf: []u8, z: *pack.Zip, out: *proto.Builder) void {
    const v = j.vol;
    const status: i32 = blk: {
        if (j.op == .read or j.op == .write) {
            if (j.len == 0 or j.len > max_io or j.off % pack.page != 0 or j.len % pack.page != 0) break :blk errno(error.Unaligned);
        }
        if ((j.op == .read or j.op == .write or j.op == .discard) and (j.off > v.size or j.len > v.size - j.off)) break :blk errno(error.OutOfRange);
        switch (j.op) {
            .read => {
                const data = buf[0..@intCast(j.len)];
                pread(v.fd, data, j.off) catch |e| break :blk errno(e);
                out.reset(.vdata, 0) catch break :blk errno(error.OutOfMemory);
                out.int(u32, j.id) catch {};
                out.int(i32, 0) catch {};
                pack.pack(gpa, data, j.deflate, z, &out.list) catch |e| break :blk errno(e);
                return;
            },
            .write => {
                const data = buf[0..@intCast(j.len)];
                const map = pack.unpack(gpa, j.body, data, z) catch |e| break :blk errno(e);
                writePages(v.fd, data, map, j.off) catch |e| break :blk errno(e);
                break :blk 0;
            },
            .flush => break :blk if (os.errno(os.fdatasync(v.fd)) == .SUCCESS) 0 else errno(error.Io),
            .discard => {
                punch(v.fd, j.off, j.len) catch |e| break :blk errno(e);
                break :blk 0;
            },
        }
    };
    out.reset(if (j.op == .read) .vdata else .vdone, 0) catch return;
    out.int(u32, j.id) catch {};
    out.int(i32, status) catch {};
}

fn pread(fd: os.fd_t, data: []u8, off: u64) !void {
    var at: usize = 0;
    while (at < data.len) {
        const rc = os.pread(fd, data[at..].ptr, data.len - at, @intCast(off + at));
        switch (os.errno(rc)) {
            .SUCCESS => {
                if (rc == 0) {
                    @memset(data[at..], 0);
                    return;
                }
                at += rc;
            },
            .INTR => {},
            else => return error.Io,
        }
    }
}

/// The non-zero pages written, runs of zero pages punched out (they read as zeros, and cost no space).
fn writePages(fd: os.fd_t, data: []const u8, map: []const u8, off: u64) !void {
    const n = data.len / pack.page;
    var i: usize = 0;
    while (i < n) {
        const nz = pack.bit(map, i);
        var e = i + 1;
        while (e < n and pack.bit(map, e) == nz) e += 1;
        const a = i * pack.page;
        const len = (e - i) * pack.page;
        if (nz) {
            var at: usize = 0;
            while (at < len) {
                const rc = os.pwrite(fd, data[a + at ..].ptr, len - at, @intCast(off + a + at));
                switch (os.errno(rc)) {
                    .SUCCESS => at += rc,
                    .INTR => {},
                    else => return error.Io,
                }
            }
        } else try punch(fd, off + a, len);
        i = e;
    }
}

fn punch(fd: os.fd_t, off: u64, len: u64) !void {
    const FALLOC_FL_KEEP_SIZE = 0x01;
    const FALLOC_FL_PUNCH_HOLE = 0x02;
    const e: os.E = if (os.is_darwin) darwin.punchHole(fd, off, len) else linux.errno(linux.fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, @intCast(off), @intCast(len)));
    switch (e) {
        .SUCCESS => {},
        // A file system without holes: zeros instead (ENOTSUP on macOS).
        .OPNOTSUPP => {
            const zero: [pack.page]u8 = @splat(0);
            var at: u64 = 0;
            while (at < len) : (at += pack.page) {
                if (os.errno(os.pwrite(fd, &zero, pack.page, @intCast(off + at))) != .SUCCESS) return error.Io;
            }
        },
        else => return error.Io,
    }
}

// --- change notifications (shared volumes) ------------------------------------------

/// A WATCH stream's end: the session's sink and channel.
pub const Sub = struct {
    sink: exec.Sink,
    chan: u16,
    next: ?*Sub = null,
};

/// inotify over a shared volume's tree (a watch per directory), its
/// changes gathered for 20 ms and sent to every subscriber. On macOS an
/// FSEvents stream over the tree instead (fsevents.zig), whose callbacks
/// and flushes run on its serial dispatch queue, as the inotify thread's do
/// here: one thread at a time touches `pending`.
pub const Watcher = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    vol: *Volume,
    fd: linux.fd_t,
    /// Each watch's directory, relative to the volume ("" its root).
    dirs: std.AutoHashMapUnmanaged(i32, []u8) = .empty,
    /// Guards subs.
    mutex: std.Io.Mutex = .init,
    subs: ?*Sub = null,
    pending: std.StringArrayHashMapUnmanaged(u8) = .empty,
    full: bool = false,
    /// macOS: the volume's real path (FSEvents reports real paths), and a flush is due.
    root: []const u8 = "",
    flush_due: bool = false,
    /// macOS: the stream's dispatch queue.
    queue: ?*anyopaque = null,

    const mask: u32 = linux.IN.CREATE | linux.IN.DELETE | linux.IN.MOVED_FROM | linux.IN.MOVED_TO |
        linux.IN.CLOSE_WRITE | linux.IN.MODIFY | linux.IN.ATTRIB | linux.IN.ONLYDIR | linux.IN.EXCL_UNLINK;

    fn start(io: std.Io, arena: std.mem.Allocator, v: *Volume) !*Watcher {
        if (os.is_darwin) {
            const w = try arena.create(Watcher);
            w.* = .{ .io = io, .gpa = std.heap.smp_allocator, .vol = v, .fd = -1 };
            try fsevents.start(w, arena);
            return w;
        }
        const fd: linux.fd_t = @intCast(try sys(linux.inotify_init1(linux.IN.CLOEXEC | linux.IN.NONBLOCK)));
        const w = try arena.create(Watcher);
        w.* = .{ .io = io, .gpa = std.heap.smp_allocator, .vol = v, .fd = fd };
        (try std.Thread.spawn(.{}, run_, .{w})).detach();
        return w;
    }

    pub fn subscribe(w: *Watcher, s: *Sub) void {
        w.mutex.lockUncancelable(w.io);
        defer w.mutex.unlock(w.io);
        s.next = w.subs;
        w.subs = s;
    }

    /// After this, `s` is no longer used (a send in progress has ended).
    pub fn unsubscribe(w: *Watcher, s: *Sub) void {
        w.mutex.lockUncancelable(w.io);
        defer w.mutex.unlock(w.io);
        var p = &w.subs;
        while (p.*) |x| : (p = &x.next) if (x == s) {
            p.* = s.next;
            return;
        };
    }

    /// Watches `rel` (relative to the volume) and every directory under it.
    fn addTree(w: *Watcher, rel: []const u8) void {
        var abs_buf: [std.fs.max_path_bytes:0]u8 = undefined;
        const abs = (if (rel.len == 0) std.fmt.bufPrintZ(&abs_buf, "{s}", .{w.vol.cfg.dir}) else std.fmt.bufPrintZ(&abs_buf, "{s}/{s}", .{ w.vol.cfg.dir, rel })) catch return;
        const wd_rc = linux.inotify_add_watch(w.fd, abs.ptr, mask);
        switch (linux.errno(wd_rc)) {
            .SUCCESS => {},
            .NOSPC => {
                if (!w.full) log("volume {s}: out of inotify watches (fs.inotify.max_user_watches): changes under {s} are not told", .{ w.vol.cfg.name, abs });
                w.full = true;
                return;
            },
            else => return,
        }
        const wd: i32 = @intCast(wd_rc);
        const owned = w.gpa.dupe(u8, rel) catch return;
        if (w.dirs.fetchPut(w.gpa, wd, owned) catch null) |old| w.gpa.free(old.value);
        var dir = std.Io.Dir.cwd().openDir(w.io, abs, .{ .iterate = true }) catch return;
        defer dir.close(w.io);
        var it = dir.iterate();
        while (it.next(w.io) catch null) |e| {
            if (e.kind != .directory) continue;
            var sub: [std.fs.max_path_bytes]u8 = undefined;
            const r = (if (rel.len == 0) std.fmt.bufPrint(&sub, "{s}", .{e.name}) else std.fmt.bufPrint(&sub, "{s}/{s}", .{ rel, e.name })) catch continue;
            w.addTree(r);
        }
    }

    pub fn note(w: *Watcher, kind: u8, path: []const u8) void {
        if (w.pending.getPtr(path)) |k| {
            // A creation or deletion says more than a write.
            if (kind == 'C' or kind == 'D') k.* = kind;
            return;
        }
        const owned = w.gpa.dupe(u8, path) catch return;
        w.pending.put(w.gpa, owned, kind) catch w.gpa.free(owned);
    }

    fn run_(w: *Watcher) void {
        w.addTree("");
        var buf: [64 << 10]u8 align(@alignOf(linux.inotify_event)) = undefined;
        var flush_at: ?i96 = null;
        while (true) {
            var timeout: i32 = -1;
            if (flush_at) |t| {
                const left = t - std.Io.Clock.awake.now(w.io).toNanoseconds();
                timeout = @intCast(std.math.clamp(@divTrunc(left, std.time.ns_per_ms), 0, 1000));
            }
            var pfd = [1]linux.pollfd{.{ .fd = w.fd, .events = linux.POLL.IN, .revents = 0 }};
            _ = linux.poll(&pfd, 1, timeout);
            while (true) {
                const n = linux.read(w.fd, &buf, buf.len);
                if (linux.errno(n) != .SUCCESS or n == 0) break;
                var at: usize = 0;
                while (at + @sizeOf(linux.inotify_event) <= n) {
                    const ev: *const linux.inotify_event = @ptrCast(@alignCast(&buf[at]));
                    const name_len = ev.len;
                    const name = std.mem.sliceTo(buf[at + @sizeOf(linux.inotify_event) ..][0..name_len], 0);
                    at += @sizeOf(linux.inotify_event) + name_len;
                    w.event(ev.wd, ev.mask, name);
                }
                if (flush_at == null and w.pending.count() != 0)
                    flush_at = std.Io.Clock.awake.now(w.io).toNanoseconds() + 20 * std.time.ns_per_ms;
            }
            if (flush_at) |t| if (std.Io.Clock.awake.now(w.io).toNanoseconds() >= t) {
                w.flush();
                flush_at = null;
            };
        }
    }

    fn event(w: *Watcher, wd: i32, m: u32, name: []const u8) void {
        if (m & linux.IN.Q_OVERFLOW != 0) return w.note('A', "");
        if (m & linux.IN.IGNORED != 0) {
            if (w.dirs.fetchRemove(wd)) |kv| w.gpa.free(kv.value);
            return;
        }
        const dir = w.dirs.get(wd) orelse return;
        var path_buf: [std.fs.max_path_bytes]u8 = undefined;
        const path = (if (name.len == 0) std.fmt.bufPrint(&path_buf, "{s}", .{dir}) else if (dir.len == 0) std.fmt.bufPrint(&path_buf, "{s}", .{name}) else std.fmt.bufPrint(&path_buf, "{s}/{s}", .{ dir, name })) catch return;
        if (m & (linux.IN.CREATE | linux.IN.MOVED_TO) != 0) {
            w.note('C', path);
            if (m & linux.IN.ISDIR != 0) w.addTree(path);
        } else if (m & (linux.IN.DELETE | linux.IN.MOVED_FROM) != 0) {
            w.note('D', path);
        } else if (m & (linux.IN.MODIFY | linux.IN.CLOSE_WRITE) != 0) {
            w.note('M', path);
        } else if (m & linux.IN.ATTRIB != 0) {
            w.note('A', path);
        }
    }

    /// Sends the pending changes to every subscriber, in DATA frames of up to 60 KiB.
    pub fn flush(w: *Watcher) void {
        defer {
            for (w.pending.keys()) |k| w.gpa.free(k);
            w.pending.clearRetainingCapacity();
        }
        w.mutex.lockUncancelable(w.io);
        defer w.mutex.unlock(w.io);
        var s = w.subs;
        while (s) |sub| : (s = sub.next) {
            var frame: std.ArrayList(u8) = .empty;
            defer frame.deinit(w.gpa);
            var it = w.pending.iterator();
            while (true) {
                const e = it.next();
                if (e == null or frame.items.len > 60 << 10) {
                    if (frame.items.len > 4) sub.sink.send(sub.sink.ctx, frame.items) catch {};
                    frame.clearRetainingCapacity();
                    if (e == null) break;
                }
                if (frame.items.len == 0) frame.appendSlice(w.gpa, &.{ @intFromEnum(proto.Type.data), 0, @truncate(sub.chan), @truncate(sub.chan >> 8) }) catch return;
                const path = e.?.key_ptr.*;
                if (path.len > 0xffff) continue;
                frame.append(w.gpa, e.?.value_ptr.*) catch return;
                frame.appendSlice(w.gpa, std.mem.asBytes(&@as(u16, @intCast(path.len)))) catch return;
                frame.appendSlice(w.gpa, path) catch return;
            }
        }
    }
};

test "claims: one key at a time, resumed by its key, lapsing after the grace" {
    var v: Volume = .{ .cfg = .{ .name = "t", .dir = "/x", .block = true, .size = 1 << 30 }, .index = 0, .meta_path = "/tmp/kwnode-volume-test.meta" };
    var st: Store = .{ .io = std.testing.io, .gpa = std.testing.allocator, .vols = (&v)[0..1], .pool = .{} };
    var held: [64]u8 = undefined;
    const a = try st.claim(&v, 1, 0, "tab a", &held);
    try std.testing.expectEqual(1, a.generation);
    try std.testing.expectError(error.Held, st.claim(&v, 2, 0, "tab b", &held));
    try std.testing.expectEqualStrings("tab a", std.mem.sliceTo(&held, 0));
    // A reconnection with the key; then both connections go, and the claim lapses later.
    try std.testing.expectEqual(a.key, (try st.claim(&v, 1, a.key, "tab a", &held)).key);
    st.drop(&v, a.key);
    st.drop(&v, a.key);
    try std.testing.expectError(error.Held, st.claim(&v, 2, 0, "tab b", &held));
    v.expires = 0;
    const b = try st.claim(&v, 2, 0, "tab b", &held);
    try std.testing.expect(b.key != a.key);
    try std.testing.expectEqual(2, b.generation);
    // The same client back while its claim lapses, with no connection holding it: taken again.
    st.drop(&v, b.key);
    const b2 = try st.claim(&v, 2, 0, "tab b", &held);
    try std.testing.expect(b2.key != b.key);
    try std.testing.expectError(error.Held, st.claim(&v, 2, 0, "tab b again", &held));
    // The same client again: its cache is still the image's.
    st.release(&v, b2.key);
    try std.testing.expectEqual(2, (try st.claim(&v, 2, 0, "tab b", &held)).generation);
}
