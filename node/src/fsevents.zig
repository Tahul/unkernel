// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A shared volume's changes on macOS (volume.zig's Watcher): an FSEvents
//! stream over its tree, file-level events (kFSEventStreamCreateFlagFileEvents,
//! NoDefer, WatchRoot) at 10 ms latency, mapped onto the inotify watcher's
//! records: C created (or moved in), D deleted (or moved out), M written,
//! A attributes; dropped events and a moved root are `A` of the whole
//! volume, as inotify's overflow is. FSEvents coalesces a path's flags, so
//! the path's state now decides between C and D (a rename is either).
//!
//! CoreServices is opened at run time (dlopen), so that kwnode links no
//! framework; libdispatch is libSystem's.
//!
//! Threads: the stream's callbacks and the 20 ms flush run on one serial
//! dispatch queue per volume, so `pending` has one thread at a time.

const std = @import("std");
const volume = @import("volume.zig");
const darwin = @import("os_darwin.zig");

const Watcher = volume.Watcher;

const FSEventStreamRef = *opaque {};
const dispatch_queue_t = *opaque {};

const Context = extern struct {
    version: isize = 0,
    info: ?*anyopaque,
    retain: ?*const anyopaque = null,
    release: ?*const anyopaque = null,
    copy_description: ?*const anyopaque = null,
};

const Callback = *const fn (FSEventStreamRef, ?*anyopaque, usize, ?*anyopaque, [*]const u32, [*]const u64) callconv(.c) void;

/// The CoreServices and CoreFoundation functions used, found by dlsym.
const Api = struct {
    FSEventStreamCreate: *const fn (?*anyopaque, Callback, *const Context, *const anyopaque, u64, f64, u32) callconv(.c) ?FSEventStreamRef,
    FSEventStreamSetDispatchQueue: *const fn (FSEventStreamRef, dispatch_queue_t) callconv(.c) void,
    FSEventStreamStart: *const fn (FSEventStreamRef) callconv(.c) u8,
    CFStringCreateWithCString: *const fn (?*anyopaque, [*:0]const u8, u32) callconv(.c) ?*const anyopaque,
    CFArrayCreate: *const fn (?*anyopaque, [*]const ?*const anyopaque, isize, ?*const anyopaque) callconv(.c) ?*const anyopaque,
    kCFTypeArrayCallBacks: *const anyopaque,
};

extern "c" fn dispatch_queue_create(label: [*:0]const u8, attr: ?*anyopaque) ?dispatch_queue_t;
extern "c" fn dispatch_after_f(when: u64, queue: dispatch_queue_t, context: ?*anyopaque, work: *const fn (?*anyopaque) callconv(.c) void) void;
extern "c" fn dispatch_time(when: u64, delta: i64) u64;

const kCFStringEncodingUTF8: u32 = 0x08000100;
const since_now: u64 = 0xFFFFFFFFFFFFFFFF;
const latency_s = 0.01;
const batch_ns = 20 * std.time.ns_per_ms;

const create_no_defer: u32 = 0x02;
const create_watch_root: u32 = 0x04;
const create_file_events: u32 = 0x10;

const must_scan_subdirs: u32 = 0x01;
const user_dropped: u32 = 0x02;
const kernel_dropped: u32 = 0x04;
const root_changed: u32 = 0x20;
const item_created: u32 = 0x100;
const item_removed: u32 = 0x200;
const item_inode_meta_mod: u32 = 0x400;
const item_renamed: u32 = 0x800;
const item_modified: u32 = 0x1000;
const item_finder_info_mod: u32 = 0x2000;
const item_change_owner: u32 = 0x4000;
const item_xattr_mod: u32 = 0x8000;

var api: ?Api = null;

/// dlopen and dlsym once (setup's thread, before any stream).
fn load() !*const Api {
    if (api) |*a| return a;
    const lazy = std.c.RTLD{ .LAZY = true };
    const cs = std.c.dlopen("/System/Library/Frameworks/CoreServices.framework/CoreServices", lazy) orelse return error.NoCoreServices;
    const cf = std.c.dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", lazy) orelse return error.NoCoreServices;
    var a: Api = undefined;
    inline for (@typeInfo(Api).@"struct".fields) |f| {
        const h = if (std.mem.startsWith(u8, f.name, "FSEvent")) cs else cf;
        const p = std.c.dlsym(h, f.name ++ "") orelse return error.NoCoreServices;
        @field(a, f.name) = @ptrCast(@alignCast(p));
    }
    api = a;
    return &api.?;
}

/// Starts `w`'s stream over its volume's directory.
pub fn start(w: *Watcher, arena: std.mem.Allocator) !void {
    const a = try load();
    const root = volume.realPath(arena, w.vol.cfg.dir) orelse return error.NoDirectory;
    w.root = root;
    const label = try std.fmt.allocPrintSentinel(arena, "kwnode.volume.{s}", .{w.vol.cfg.name}, 0);
    const queue = dispatch_queue_create(label.ptr, null) orelse return error.NoQueue;
    const path = a.CFStringCreateWithCString(null, root.ptr, kCFStringEncodingUTF8) orelse return error.OutOfMemory;
    const paths = [1]?*const anyopaque{path};
    const array = a.CFArrayCreate(null, &paths, 1, a.kCFTypeArrayCallBacks) orelse return error.OutOfMemory;
    const ctx: Context = .{ .info = w };
    // The stream lives as long as kwnode (as the inotify watcher's thread does).
    const stream = a.FSEventStreamCreate(null, callback, &ctx, array, since_now, latency_s, create_file_events | create_no_defer | create_watch_root) orelse return error.NoStream;
    w.queue = queue;
    a.FSEventStreamSetDispatchQueue(stream, queue);
    if (a.FSEventStreamStart(stream) == 0) return error.NoStream;
}

fn callback(_: FSEventStreamRef, info: ?*anyopaque, n: usize, paths_raw: ?*anyopaque, flags: [*]const u32, _: [*]const u64) callconv(.c) void {
    const w: *Watcher = @ptrCast(@alignCast(info.?));
    const paths: [*]const [*:0]const u8 = @ptrCast(@alignCast(paths_raw.?));
    for (0..n) |i| event(w, std.mem.span(paths[i]), flags[i]);
    if (w.pending.count() != 0 and !w.flush_due) {
        w.flush_due = true;
        dispatch_after_f(dispatch_time(0, batch_ns), @ptrCast(w.queue.?), w, flushNow);
    }
}

fn flushNow(ctx: ?*anyopaque) callconv(.c) void {
    const w: *Watcher = @ptrCast(@alignCast(ctx.?));
    w.flush_due = false;
    w.flush();
}

fn event(w: *Watcher, path: [:0]const u8, f: u32) void {
    const rel = relative(w.root, path) orelse return;
    if (f & (must_scan_subdirs | user_dropped | kernel_dropped | root_changed) != 0) return w.note('A', "");
    // The root itself is neither made nor removed while it is watched (inotify tells its attributes alone).
    if (rel.len == 0) {
        if (kind(f, true) == 'A') w.note('A', "");
        return;
    }
    if (kind(f, darwin.exists(path.ptr))) |k| w.note(k, rel);
}

/// The record for an item's coalesced flags `f`, given whether it exists now.
fn kind(f: u32, exists: bool) ?u8 {
    if (f & (item_removed | item_renamed) != 0 and !exists) return 'D';
    if (f & (item_created | item_renamed | item_removed) != 0 and exists) return 'C';
    if (f & item_modified != 0) return 'M';
    if (f & (item_inode_meta_mod | item_change_owner | item_xattr_mod | item_finder_info_mod) != 0) return 'A';
    return null;
}

/// `path` relative to `root` ("" for the root itself); null outside it.
fn relative(root: []const u8, path: []const u8) ?[]const u8 {
    if (!std.mem.startsWith(u8, path, root)) return null;
    const rest = path[root.len..];
    if (rest.len == 0) return "";
    if (rest[0] != '/') return null;
    return std.mem.trimEnd(u8, rest[1..], "/");
}

test "FSEvents flags as change records" {
    try std.testing.expectEqual(@as(?u8, 'C'), kind(item_created | item_modified, true));
    try std.testing.expectEqual(@as(?u8, 'D'), kind(item_created | item_removed, false));
    try std.testing.expectEqual(@as(?u8, 'D'), kind(item_renamed, false));
    try std.testing.expectEqual(@as(?u8, 'C'), kind(item_renamed, true));
    try std.testing.expectEqual(@as(?u8, 'M'), kind(item_modified, true));
    try std.testing.expectEqual(@as(?u8, 'A'), kind(item_xattr_mod, true));
    try std.testing.expectEqual(@as(?u8, null), kind(0, true));
    try std.testing.expectEqualStrings("a/b", relative("/private/tmp/v", "/private/tmp/v/a/b").?);
    try std.testing.expectEqualStrings("", relative("/private/tmp/v", "/private/tmp/v").?);
    try std.testing.expectEqual(@as(?[]const u8, null), relative("/private/tmp/v", "/private/tmp/vx/a"));
}
