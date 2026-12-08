// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode.toml: a flat subset of TOML (`key = value` lines, `#` comments;
//! strings, integers, booleans, sizes as "16G", arrays of strings). No
//! tables: the file is short on purpose (node/README.md). Parsed once at
//! start; `findService` from any thread (it reads only).

const std = @import("std");
const builtin = @import("builtin");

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
    /// Encoded external presents (test/vk/relay.mjs --frames-port), "tcp:HOST:PORT"
    /// or "unix:PATH"; empty: none (Vulkan frames are read back).
    gpu_frames: []const u8 = "",
    /// kwdisplay's socket (node/DISPLAY.md: macOS apps and simulators),
    /// "unix:PATH" or "tcp:HOST:PORT"; empty: none.
    display: []const u8 = "",
    listen: []const u8 = "0.0.0.0:7443",
    /// The secret every client presents in its hello; empty refuses all.
    token: []const u8 = "",
    /// Origins a browser may connect from ("*": any); Node clients send none.
    allow_origins: []const []const u8 = &.{},
    /// Shown to clients.
    name: []const u8 = "kwnode",
    /// Reserved for a reconnect window (seconds): parsed, not used yet.
    grace: u32 = 30,
    /// What runs the remote cores' user code (node/README.md, Executors).
    /// Hypervisor.framework on a Mac with Apple Silicon, else kwemu.
    executor: Executor = if (builtin.os.tag == .macos and builtin.cpu.arch == .aarch64) .hvf else .native,
    /// Local TCP (or unix) services a guest may reach by name (SERVICE streams).
    services: []const Service = &.{},
    /// Run programs for guests (EXEC streams; node/README.md, Remote execution).
    exec: bool = false,
    /// Storage guests mount (node/README.md, Volumes).
    volumes: []const Volume = &.{},
};

/// `NAME=DIR[:SIZE][:/GUEST/PATH][:block]` in `volumes`: a shared volume is
/// the directory DIR itself (SIZE unused); a block volume is the image
/// DIR/NAME.img of SIZE (required).
pub const Volume = struct {
    name: []const u8,
    dir: []const u8,
    size: u64 = 0,
    /// Where guests mount it; empty: /mnt/NODE/NAME.
    path: []const u8 = "",
    block: bool = false,
};

/// A volume entry, or null if it is malformed.
pub fn parseVolume(item: []const u8) ?Volume {
    const eq = std.mem.indexOfScalar(u8, item, '=') orelse return null;
    var v: Volume = .{ .name = item[0..eq], .dir = "" };
    if (v.name.len == 0 or v.name.len > 64) return null;
    for (v.name) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return null;
    var it = std.mem.splitScalar(u8, item[eq + 1 ..], ':');
    v.dir = it.next() orelse return null;
    if (v.dir.len < 2 or v.dir[0] != '/') return null;
    var have_size = false;
    while (it.next()) |f| {
        if (std.mem.eql(u8, f, "block")) {
            v.block = true;
        } else if (std.mem.eql(u8, f, "shared")) {
            v.block = false;
        } else if (f.len != 0 and f[0] == '/') {
            if (v.path.len != 0) return null;
            v.path = f;
        } else {
            var d: Diag = .{};
            v.size = size(f, &d) catch return null;
            have_size = true;
        }
    }
    if (v.block and (!have_size or v.size < 64 << 20)) return null;
    return v;
}

/// `name=tcp:HOST:PORT` or `name=unix:PATH` in `services`; `name=tcp:HOST:LO-HI`
/// is a range of ports, each reached as `name:PORT`, and
/// `name=tcp:A.B.C.D/LEN:LO-HI` a range of ports of every IPv4 address in a
/// network, each reached as `name:IP:PORT` (findService).
pub const Service = struct { name: []const u8, target: []const u8 };

/// The target of SERVICE stream `name`: a service's, or for `NAME:PORT` in a
/// range `tcp:HOST:PORT` (`NAME:IP:PORT` in a network's range
/// `tcp:IP:PORT`), written in `buf`.
pub fn findService(services: []const Service, name: []const u8, buf: []u8) ?[]const u8 {
    for (services) |sv| {
        const r = portRange(sv.target) orelse {
            if (std.mem.eql(u8, sv.name, name)) return sv.target;
            continue;
        };
        if (name.len <= sv.name.len + 1 or !std.mem.startsWith(u8, name, sv.name) or name[sv.name.len] != ':') continue;
        var digits = name[sv.name.len + 1 ..];
        var host = r.host;
        var ip_buf: [15]u8 = undefined;
        if (parseCidr(r.host)) |net| {
            const colon = std.mem.indexOfScalar(u8, digits, ':') orelse continue;
            const ip = parseIp4(digits[0..colon]) orelse continue;
            if (ip & net.mask != net.addr) continue;
            host = std.fmt.bufPrint(&ip_buf, "{d}.{d}.{d}.{d}", .{ ip >> 24, ip >> 16 & 255, ip >> 8 & 255, ip & 255 }) catch unreachable;
            digits = digits[colon + 1 ..];
        }
        if (digits.len == 0 or !std.ascii.isDigit(digits[0])) continue;
        const port = std.fmt.parseInt(u16, digits, 10) catch continue;
        if (port < r.lo or port > r.hi) continue;
        return std.fmt.bufPrint(buf, "tcp:{s}:{d}", .{ host, port }) catch null;
    }
    return null;
}

const Cidr = struct { addr: u32, mask: u32 };

/// "A.B.C.D/LEN", LEN 0-32; the address's host bits are ignored.
fn parseCidr(s: []const u8) ?Cidr {
    const slash = std.mem.indexOfScalar(u8, s, '/') orelse return null;
    const addr = parseIp4(s[0..slash]) orelse return null;
    const len_s = s[slash + 1 ..];
    if (len_s.len == 0 or len_s.len > 2 or !std.ascii.isDigit(len_s[0])) return null;
    const len = std.fmt.parseInt(u6, len_s, 10) catch return null;
    if (len > 32) return null;
    const mask: u32 = if (len == 0) 0 else ~@as(u32, 0) << @intCast(32 - @as(u32, len));
    return .{ .addr = addr & mask, .mask = mask };
}

/// "A.B.C.D", each 0-255 in at most three decimal digits.
fn parseIp4(s: []const u8) ?u32 {
    var ip: u32 = 0;
    var parts = std.mem.splitScalar(u8, s, '.');
    var n: usize = 0;
    while (parts.next()) |p| : (n += 1) {
        if (n == 4 or p.len == 0 or p.len > 3) return null;
        for (p) |ch| if (!std.ascii.isDigit(ch)) return null;
        ip = ip << 8 | (std.fmt.parseInt(u8, p, 10) catch return null);
    }
    return if (n == 4) ip else null;
}

const PortRange = struct { host: []const u8, lo: u16, hi: u16 };

/// "tcp:HOST:LO-HI", 1 <= LO <= HI; HOST as written ("[::1]" too).
fn portRange(target: []const u8) ?PortRange {
    if (!std.mem.startsWith(u8, target, "tcp:")) return null;
    const colon = std.mem.lastIndexOfScalar(u8, target, ':') orelse return null;
    if (colon < 5) return null;
    const ports = target[colon + 1 ..];
    const dash = std.mem.indexOfScalar(u8, ports, '-') orelse return null;
    const lo = std.fmt.parseInt(u16, ports[0..dash], 10) catch return null;
    const hi = std.fmt.parseInt(u16, ports[dash + 1 ..], 10) catch return null;
    if (lo == 0 or lo > hi) return null;
    return .{ .host = target[4..colon], .lo = lo, .hi = hi };
}

/// `native`: the native kwemu, without a JIT. `wasmtime`: kwemu's wasm build
/// with its JIT on Wasmtime (a kwnode built with -Dwasmtime).
pub const Executor = enum { native, wasmtime, hvf };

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
        } else if (std.mem.eql(u8, key, "gpu_frames")) {
            c.gpu_frames = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "display")) {
            c.display = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "listen")) {
            c.listen = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "token")) {
            c.token = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "name")) {
            c.name = try string(arena, val, diag);
        } else if (std.mem.eql(u8, key, "grace")) {
            c.grace = @intCast(@min(try int(val, diag), 3600));
        } else if (std.mem.eql(u8, key, "executor")) {
            c.executor = std.meta.stringToEnum(Executor, try string(arena, val, diag)) orelse
                return bad(diag, "executor must be \"native\", \"wasmtime\" or \"hvf\"");
        } else if (std.mem.eql(u8, key, "exec")) {
            c.exec = try boolean(val, diag);
        } else if (std.mem.eql(u8, key, "allow_origins")) {
            try strings(arena, val, &origins, diag, "allow_origins must be an array of strings");
        } else if (std.mem.eql(u8, key, "services")) {
            const msg = "services must be an array of \"name=tcp:HOST:PORT\", \"name=tcp:HOST:LO-HI\", \"name=tcp:A.B.C.D/LEN:LO-HI\" or \"name=unix:PATH\"";
            var items: std.ArrayList([]const u8) = .empty;
            try strings(arena, val, &items, diag, msg);
            var list: std.ArrayList(Service) = .empty;
            for (items.items) |item| {
                const eq2 = std.mem.indexOfScalar(u8, item, '=') orelse return bad(diag, msg);
                const s: Service = .{ .name = item[0..eq2], .target = item[eq2 + 1 ..] };
                const ok = s.name.len != 0 and if (std.mem.startsWith(u8, s.target, "unix:"))
                    s.target.len > 5
                else
                    std.mem.startsWith(u8, s.target, "tcp:") and if (portRange(s.target)) |r|
                        std.mem.indexOfScalar(u8, r.host, '/') == null or parseCidr(r.host) != null
                    else
                        splitHostPort(s.target) != null and std.mem.indexOfScalar(u8, s.target, '/') == null;
                if (!ok) return bad(diag, msg);
                try list.append(arena, s);
            }
            c.services = try list.toOwnedSlice(arena);
        } else if (std.mem.eql(u8, key, "volumes")) {
            const msg = "volumes must be an array of \"NAME=DIR[:SIZE][:/GUEST/PATH][:block]\" (a block volume needs a SIZE of at least 64M)";
            var items: std.ArrayList([]const u8) = .empty;
            try strings(arena, val, &items, diag, msg);
            var list: std.ArrayList(Volume) = .empty;
            for (items.items) |item| {
                const v = parseVolume(item) orelse return bad(diag, msg);
                for (list.items) |o| if (std.mem.eql(u8, o.name, v.name)) return bad(diag, "two volumes have the same name");
                try list.append(arena, v);
            }
            c.volumes = try list.toOwnedSlice(arena);
        } else {
            diag.msg = "unknown key";
            return error.UnknownKey;
        }
    }
    c.allow_origins = try origins.toOwnedSlice(arena);
    return c;
}

/// An array of strings, one line: `["a", "b"]`.
fn strings(arena: std.mem.Allocator, val: []const u8, out: *std.ArrayList([]const u8), diag: *Diag, msg: []const u8) Error!void {
    if (val.len < 2 or val[0] != '[' or val[val.len - 1] != ']') return bad(diag, msg);
    var items = std.mem.splitScalar(u8, val[1 .. val.len - 1], ',');
    while (items.next()) |item| {
        const s = std.mem.trim(u8, item, " \t");
        if (s.len == 0) continue;
        try out.append(arena, try string(arena, s, diag));
    }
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
    try std.testing.expect(!c.exec);
    try std.testing.expectEqual(0, c.services.len);
}

test "services and exec" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    var d: Diag = .{};
    const c = try parse(a, "exec = true\nservices = [\"nfs=tcp:127.0.0.1:2049\", \"db=unix:/run/db.sock\"]\n", &d);
    try std.testing.expect(c.exec);
    try std.testing.expectEqual(2, c.services.len);
    try std.testing.expectEqualStrings("nfs", c.services[0].name);
    try std.testing.expectEqualStrings("tcp:127.0.0.1:2049", c.services[0].target);
    try std.testing.expectEqualStrings("unix:/run/db.sock", c.services[1].target);
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"nfs\"]\n", &d));
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"nfs=127.0.0.1:2049\"]\n", &d));
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"=tcp:127.0.0.1:2049\"]\n", &d));
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"port=tcp:127.0.0.1:9-8\"]\n", &d));
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"port=tcp:127.0.0.1:0-8\"]\n", &d));
}

test "service names and port ranges" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var d: Diag = .{};
    const c = try parse(arena_state.allocator(), "services = [\"docker=unix:/run/docker.sock\", \"port=tcp:127.0.0.1:1024-65535\", \"v6=tcp:[::1]:80-81\"]\n", &d);
    var buf: [64]u8 = undefined;
    try std.testing.expectEqualStrings("unix:/run/docker.sock", findService(c.services, "docker", &buf).?);
    try std.testing.expectEqualStrings("tcp:127.0.0.1:8080", findService(c.services, "port:8080", &buf).?);
    try std.testing.expectEqualStrings("tcp:127.0.0.1:65535", findService(c.services, "port:65535", &buf).?);
    try std.testing.expectEqualStrings("tcp:[::1]:81", findService(c.services, "v6:81", &buf).?);
    try std.testing.expectEqual(81, splitHostPort(findService(c.services, "v6:81", &buf).?).?.port);
    for ([_][]const u8{ "port", "port:", "port:1023", "port:65536", "port:+8080", "port:80x", "docker:1", "v6:82", "nope" }) |n|
        try std.testing.expectEqual(null, findService(c.services, n, &buf));
}

test "network port ranges" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    var d: Diag = .{};
    const c = try parse(a, "services = [\"net=tcp:10.88.0.0/16:1-65535\", \"one=tcp:10.0.0.7/32:80-80\"]\n", &d);
    var buf: [64]u8 = undefined;
    try std.testing.expectEqualStrings("tcp:10.88.2.10:80", findService(c.services, "net:10.88.2.10:80", &buf).?);
    try std.testing.expectEqualStrings("tcp:10.88.255.255:65535", findService(c.services, "net:10.88.255.255:65535", &buf).?);
    try std.testing.expectEqualStrings("tcp:10.88.1.2:22", findService(c.services, "net:010.88.001.2:22", &buf).?);
    try std.testing.expectEqualStrings("tcp:10.0.0.7:80", findService(c.services, "one:10.0.0.7:80", &buf).?);
    for ([_][]const u8{ "net", "net:80", "net:10.88.2.10", "net:10.88.2.10:", "net:10.89.0.1:80", "net:10.88.2.10:0", "net:10.88.2.256:80",
        "net:10.88.2:80", "net:10.88.2.1.1:80", "net:10.88.2.+1:80", "net:[::1]:80", "net:10.88.2.10:+80", "one:10.0.0.8:80", "one:10.0.0.7:81" }) |n|
        try std.testing.expectEqual(null, findService(c.services, n, &buf));
    for ([_][]const u8{ "10.88.0.0/33", "10.88.0/16", "10.88.0.0/", "10.88.0.0/+8" }) |net| {
        const text = try std.fmt.allocPrint(a, "services = [\"net=tcp:{s}:1-65535\"]\n", .{net});
        try std.testing.expectError(error.BadValue, parse(a, text, &d));
    }
    try std.testing.expectError(error.BadValue, parse(a, "services = [\"net=tcp:10.88.0.0/16:80\"]\n", &d));
}

test "errors name the line" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var d: Diag = .{};
    try std.testing.expectError(error.UnknownKey, parse(arena_state.allocator(), "cores = 2\nrma = 1G\n", &d));
    try std.testing.expectEqual(2, d.line);
    try std.testing.expectError(error.BadValue, parse(arena_state.allocator(), "cores = 64\n", &d));
    try std.testing.expectError(error.BadValue, parse(arena_state.allocator(), "ram = 12X\n", &d));
    try std.testing.expectError(error.BadValue, parse(arena_state.allocator(), "executor = \"v8\"\n", &d));
    try std.testing.expectEqual(Executor.wasmtime, (try parse(arena_state.allocator(), "executor = \"wasmtime\"\n", &d)).executor);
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

test "random and mutated configs: a Config or an error naming a line, never a crash" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const a = arena_state.allocator();
    const example =
        \\cores = 4
        \\ram = "16G"
        \\gpu = true
        \\token = "t" # c
        \\allow_origins = ["https://a", "*"]
        \\services = ["nfs=tcp:127.0.0.1:2049", "p=tcp:127.0.0.1:1-9", "n=tcp:10.0.0.0/8:1-2", "u=unix:/x"]
        \\executor = "native"
        \\grace = 99999
    ;
    const alphabet = "=\"[],#:/-.0123456789GMKTabcdefgnprstux \t\n\\";
    var rng = std.Random.DefaultPrng.init(0xc0f19);
    const r = rng.random();
    var buf: [512]u8 = undefined;
    var name: [64]u8 = undefined;
    for (0..20000) |round| {
        var n: usize = undefined;
        if (round % 2 == 0) {
            n = example.len;
            @memcpy(buf[0..n], example);
            for (0..r.uintLessThan(usize, 8)) |_| buf[r.uintLessThan(usize, n)] = alphabet[r.uintLessThan(usize, alphabet.len)];
        } else {
            n = r.uintLessThan(usize, 200);
            for (buf[0..n]) |*b| b.* = alphabet[r.uintLessThan(usize, alphabet.len)];
        }
        var d: Diag = .{};
        const c = parse(a, buf[0..n], &d) catch {
            try std.testing.expect(d.line >= 1 and d.msg.len != 0);
            continue;
        };
        try std.testing.expect(c.cores >= 1 and c.cores <= 32);
        // Every service a name can reach is a target the relay can parse.
        var out: [300]u8 = undefined;
        for (0..20) |_| {
            const k = r.uintLessThan(usize, name.len);
            for (name[0..k]) |*b| b.* = alphabet[r.uintLessThan(usize, alphabet.len)];
            if (findService(c.services, name[0..k], &out)) |t|
                try std.testing.expect(std.mem.startsWith(u8, t, "unix:") or splitHostPort(t) != null);
        }
    }
}

test "volume entries" {
    const v = parseVolume("work=/srv/kw/work").?;
    try std.testing.expectEqualStrings("/srv/kw/work", v.dir);
    try std.testing.expect(!v.block);
    const b = parseVolume("home=/srv/kw:200G:/home:block").?;
    try std.testing.expect(b.block);
    try std.testing.expectEqual(200 << 30, b.size);
    try std.testing.expectEqualStrings("/home", b.path);
    try std.testing.expectEqual(null, parseVolume("x=/srv:block"));
    try std.testing.expectEqual(null, parseVolume("a/b=/srv"));
    try std.testing.expectEqual(null, parseVolume("x=srv"));
    try std.testing.expectEqual(null, parseVolume("x=/srv:/a:/b"));
}
