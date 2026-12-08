// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A guest's attached containers end with its lease (node/README.md,
//! Docker). The guest's docker shim labels a `docker run` without `-d` on
//! this node `kw.lease=ID`, ID its lease here; when that lease ends, this
//! removes them through Docker's API on its unix socket (the `docker`
//! service), as their client is gone; at start, every labelled one (no
//! lease is live then: they are a previous run's). Containers run with
//! `-d`, or by anything else, are left alone.
//!
//! Threads: `reap` starts a thread of its own (the session's teardown must
//! not wait for Docker).

const std = @import("std");
const os = @import("os.zig");
const config = @import("config.zig");
const log = @import("log.zig").log;

/// The label the guest's shim gives an attached container.
pub const label = "kw.lease";

/// Removes lease `id`'s attached containers (null: every lease's), if the node has a unix `docker` service.
pub fn reap(services: []const config.Service, id: ?u32) void {
    var buf: [256]u8 = undefined;
    const target = config.findService(services, "docker", &buf) orelse return;
    if (!std.mem.startsWith(u8, target, "unix:")) return;
    const job = std.heap.page_allocator.create(Job) catch return;
    job.* = .{ .id = id };
    const n = @min(target.len - 5, job.path.len - 1);
    @memcpy(job.path[0..n], target[5..][0..n]);
    job.path[n] = 0;
    const t = std.Thread.spawn(.{}, Job.run, .{job}) catch {
        std.heap.page_allocator.destroy(job);
        return;
    };
    t.detach();
}

/// sockaddr_un's path: 108 bytes on Linux, 104 on macOS.
const max_path = @typeInfo(@FieldType(os.sockaddr.un, "path")).array.len;

const Job = struct {
    id: ?u32,
    path: [max_path]u8 = @splat(0),

    fn run(j: *Job) void {
        defer std.heap.page_allocator.destroy(j);
        var arena_state = std.heap.ArenaAllocator.init(std.heap.page_allocator);
        defer arena_state.deinit();
        const a = arena_state.allocator();
        // filters={"label":["kw.lease=ID"]} (or ["kw.lease"]), URL-encoded.
        const value = if (j.id) |id| std.fmt.allocPrint(a, "%3D{d}", .{id}) catch return else "";
        const list = std.fmt.allocPrint(a, "GET /containers/json?all=1&filters=%7B%22label%22%3A%5B%22{s}{s}%22%5D%7D HTTP/1.0\r\nHost: docker\r\n\r\n", .{ label, value }) catch return;
        const what = if (j.id) |id| std.fmt.allocPrint(a, "lease {d}", .{id}) catch return else "start";
        const body = request(a, &j.path, list) catch |e| return log("{s}: Docker: {s}", .{ what, @errorName(e) });
        const ids = containerIds(a, body) catch return log("{s}: Docker: a list it did not expect", .{what});
        var removed: usize = 0;
        for (ids) |cid| {
            const del = std.fmt.allocPrint(a, "DELETE /containers/{s}?force=1&v=1 HTTP/1.0\r\nHost: docker\r\n\r\n", .{cid}) catch return;
            _ = request(a, &j.path, del) catch continue;
            removed += 1;
        }
        if (removed != 0) log("{s}: removed {d} attached container{s} (their client is gone)", .{ what, removed, if (removed == 1) "" else "s" });
    }
};

/// One HTTP/1.0 exchange on the unix socket at `path`: the body of a 2xx answer.
fn request(a: std.mem.Allocator, path: *const [max_path]u8, req: []const u8) ![]const u8 {
    const fd: os.fd_t = @intCast(try sysErr(os.socket(os.AF.UNIX, os.SOCK.STREAM | os.SOCK.CLOEXEC, 0)));
    defer _ = os.close(fd);
    var addr: os.sockaddr.un = .{ .family = os.AF.UNIX, .path = undefined };
    @memcpy(addr.path[0..path.len], path);
    _ = try sysErr(os.connect(fd, @ptrCast(&addr), @sizeOf(os.sockaddr.un)));
    var at: usize = 0;
    while (at < req.len) at += try sysErr(os.write(fd, req[at..].ptr, req.len - at));
    var out: std.ArrayList(u8) = .empty;
    var chunk: [16384]u8 = undefined;
    while (true) {
        const n = try sysErr(os.read(fd, &chunk, chunk.len));
        if (n == 0) break;
        if (out.items.len + n > 16 << 20) return error.TooLong;
        try out.appendSlice(a, chunk[0..n]);
    }
    const r = out.items;
    if (r.len < 12 or !std.mem.startsWith(u8, r, "HTTP/1.") or r[9] != '2') return error.DockerRefused;
    const head_end = std.mem.indexOf(u8, r, "\r\n\r\n") orelse return error.BadAnswer;
    return r[head_end + 4 ..];
}

fn sysErr(rc: usize) !usize {
    return switch (os.errno(rc)) {
        .SUCCESS => rc,
        .NOENT, .CONNREFUSED => error.NoDocker,
        else => error.SystemCall,
    };
}

/// The "Id"s of /containers/json's answer.
fn containerIds(a: std.mem.Allocator, body: []const u8) ![]const []const u8 {
    const C = struct { Id: []const u8 };
    const list = try std.json.parseFromSliceLeaky([]const C, a, body, .{ .ignore_unknown_fields = true });
    const ids = try a.alloc([]const u8, list.len);
    for (list, ids) |c, *d| {
        // A container id is hex: nothing else goes into the next request's path.
        for (c.Id) |ch| if (!std.ascii.isHex(ch)) return error.BadId;
        d.* = c.Id;
    }
    return ids;
}

test "container ids from Docker's list; anything but hex is refused" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    const ids = try containerIds(a, "[{\"Id\":\"ab12\",\"Names\":[\"/x\"]},{\"Id\":\"cd34\"}]");
    try std.testing.expectEqual(2, ids.len);
    try std.testing.expectEqualStrings("cd34", ids[1]);
    try std.testing.expectEqual(0, (try containerIds(a, "[]")).len);
    try std.testing.expectError(error.BadId, containerIds(a, "[{\"Id\":\"../../x\"}]"));
}
