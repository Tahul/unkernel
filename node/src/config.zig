// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode.toml: a flat subset of TOML (`key = value` lines, `#` comments;
//! strings, integers, booleans, sizes as "16G", arrays of strings). No
//! tables: the file is short on purpose (node/README.md).

const std = @import("std");

pub const Config = struct {
    /// Remote cores offered (worker threads).
    cores: u16 = 1,
    /// Bytes of memory offered (the cores' page cache and, later, swap).
    ram: u64 = 1 << 30,
    /// Offer a remote GPU: kwvk streams go to `gpu_vk`, virgl to `gpu_gl`.
    gpu: bool = false,
    /// Where the node's Vulkan renderer listens, "tcp:HOST:PORT"
    /// (test/vk/relay.mjs on a headless Chromium with WebGPU).
    gpu_vk: []const u8 = "tcp:127.0.0.1:10210",
    /// The vtest stream server for remote OpenGL (test/gl/stream-relay.js),
    /// "tcp:HOST:PORT" or "unix:PATH"; empty: no GL.
    gpu_gl: []const u8 = "",
    /// The nvidia-smi relay (node/smi-relay.mjs), "tcp:HOST:PORT" or
    /// "unix:PATH"; empty: none.
    gpu_smi: []const u8 = "",
    listen: []const u8 = "0.0.0.0:7443",
    /// The secret every client presents in its hello; empty refuses all.
    token: []const u8 = "",
    /// Origins a browser may connect from ("*": any); Node clients send none.
    allow_origins: []const []const u8 = &.{},
    /// Shown to clients.
    name: []const u8 = "kwnode",
    /// Seconds a lease survives a dropped connection (the grace window).
    grace: u32 = 30,
};

pub const Error = error{ Syntax, UnknownKey, BadValue, OutOfMemory };

pub const Diag = struct {
    line: usize = 0,
    msg: []const u8 = "",
};

/// Parses `text`; strings are copies in `arena`. On error `diag` says where.
pub fn parse(arena: std.mem.Allocator, text: []const u8, diag: *Diag) Error!Config {
    var c: Config = .{};
    var origins: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, text, '\n');
    var line_no: usize = 0;
    while (it.next()) |raw| {
        line_no += 1;
        diag.line = line_no;
        const line = std.mem.trim(u8, stripComment(raw), " \t\r");
        if (line.len == 0) continue;
        const eq = std.mem.indexOfScalar(u8, line, '=') orelse {
            diag.msg = "expected key = value";
            return error.Syntax;
        };
        const key = std.mem.trim(u8, line[0..eq], " \t");
        const val = std.mem.trim(u8, line[eq + 1 ..], " \t");
        if (std.mem.eql(u8, key, "cores")) {
            const n = try int(val, diag);
            if (n == 0 or n > 32) return bad(diag, "cores must be 1-32 (a guest has at most 32 CPUs)");
            c.cores = @intCast(n);
        } else if (std.mem.eql(u8, key, "ram")) {
            c.ram = try size(val, diag);
        } else if (std.mem.eql(u8, key, "gpu")) {
            c.gpu = try boolean(val, diag);
        } else if (std.mem.eql(u8, key, "gpu_vk")) {
            c.gpu_vk = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "gpu_gl")) {
            c.gpu_gl = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "gpu_smi")) {
            c.gpu_smi = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "listen")) {
            c.listen = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "token")) {
            c.token = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "name")) {
            c.name = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "grace")) {
            c.grace = @intCast(@min(try int(val, diag), 3600));
        } else if (std.mem.eql(u8, key, "allow_origins")) {
            if (val.len < 2 or val[0] != '[' or val[val.len - 1] != ']') return bad(diag, "allow_origins must be an array of strings");
            var items = std.mem.splitScalar(u8, val[1 .. val.len - 1], ',');
            while (items.next()) |item| {
                const s = std.mem.trim(u8, item, " \t");
                if (s.len == 0) continue;
                try origins.append(arena, try string(arena, s, diag));
            }
        } else {
            diag.msg = "unknown key";
            return error.UnknownKey;
        }
    }
    c.allow_origins = try origins.toOwnedSlice(arena);
    return c;
}

fn stripComment(s: []const u8) []const u8 {
    var in_str = false;
    for (s, 0..) |ch, i| {
        if (ch == '"') in_str = !in_str;
        if (ch == '#' and !in_str) return s[0..i];
    }
    return s;
}

fn bad(diag: *Diag, msg: []const u8) Error {
    diag.msg = msg;
    return error.BadValue;
}

fn int(v: []const u8, diag: *Diag) Error!u64 {
    return std.fmt.parseInt(u64, v, 10) catch bad(diag, "expected an integer");
}

fn boolean(v: []const u8, diag: *Diag) Error!bool {
    if (std.mem.eql(u8, v, "true")) return true;
    if (std.mem.eql(u8, v, "false")) return false;
    return bad(diag, "expected true or false");
}

fn string(arena: std.mem.Allocator, v: []const u8, diag: *Diag) Error![]const u8 {
    if (v.len < 2 or v[0] != '"' or v[v.len - 1] != '"') return bad(diag, "expected a \"string\"");
    const s = v[1 .. v.len - 1];
    if (std.mem.indexOfScalar(u8, s, '\\') != null or std.mem.indexOfScalar(u8, s, '"') != null)
        return bad(diag, "escapes and quotes inside strings are not supported");
    return arena.dupe(u8, s);
}

/// "16G", "512M", "1T", "65536" (bytes); quoted or not.
pub fn size(v0: []const u8, diag: *Diag) Error!u64 {
    const v = if (v0.len >= 2 and v0[0] == '"' and v0[v0.len - 1] == '"') v0[1 .. v0.len - 1] else v0;
    if (v.len == 0) return bad(diag, "expected a size such as \"16G\"");
    var digits = v;
    var mul: u64 = 1;
    switch (std.ascii.toUpper(v[v.len - 1])) {
        'K' => mul = 1 << 10,
        'M' => mul = 1 << 20,
        'G' => mul = 1 << 30,
        'T' => mul = 1 << 40,
        else => {},
    }
    if (mul != 1) digits = v[0 .. v.len - 1];
    const n = std.fmt.parseInt(u64, digits, 10) catch return bad(diag, "expected a size such as \"16G\"");
    return std.math.mul(u64, n, mul) catch bad(diag, "size too large");
}

pub const HostPort = struct { host: []const u8, port: u16 };

/// "HOST:PORT" (IPv6 as "[::1]:7443"); a "tcp:" prefix is skipped.
pub fn splitHostPort(s0: []const u8) ?HostPort {
    const s = if (std.mem.startsWith(u8, s0, "tcp:")) s0[4..] else s0;
    const colon = std.mem.lastIndexOfScalar(u8, s, ':') orelse return null;
    var host = s[0..colon];
    if (host.len >= 2 and host[0] == '[' and host[host.len - 1] == ']') host = host[1 .. host.len - 1];
    const port = std.fmt.parseInt(u16, s[colon + 1 ..], 10) catch return null;
    return .{ .host = host, .port = port };
}

test "parse the example config" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var d: Diag = .{};
    const c = try parse(arena_state.allocator(),
        \\# kwnode.toml
        \\cores = 4
        \\ram   = "16G"   # reserved up front
        \\gpu   = true
        \\listen = "0.0.0.0:7443"
        \\token  = "change-me"
        \\allow_origins = ["https://unkernel.example", "http://localhost:3000"]
    , &d);
    try std.testing.expectEqual(4, c.cores);
    try std.testing.expectEqual(16 << 30, c.ram);
    try std.testing.expect(c.gpu);
    try std.testing.expectEqualStrings("change-me", c.token);
    try std.testing.expectEqual(2, c.allow_origins.len);
    try std.testing.expectEqualStrings("http://localhost:3000", c.allow_origins[1]);
}

test "errors name the line" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var d: Diag = .{};
    try std.testing.expectError(error.UnknownKey, parse(arena_state.allocator(), "cores = 2\nrma = 1G\n", &d));
    try std.testing.expectEqual(2, d.line);
    try std.testing.expectError(error.BadValue, parse(arena_state.allocator(), "cores = 64\n", &d));
    try std.testing.expectError(error.BadValue, parse(arena_state.allocator(), "ram = 12X\n", &d));
}

test "sizes and host:port" {
    var d: Diag = .{};
    try std.testing.expectEqual(512 << 20, try size("512M", &d));
    try std.testing.expectEqual(4096, try size("4096", &d));
    const hp = splitHostPort("[::1]:7443").?;
    try std.testing.expectEqualStrings("::1", hp.host);
    try std.testing.expectEqual(7443, hp.port);
    try std.testing.expectEqual(10210, splitHostPort("tcp:127.0.0.1:10210").?.port);
}
