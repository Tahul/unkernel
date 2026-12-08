// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A core's executor thread (node/PROTOCOL.md, RUN and EVENT): one thread
//! for all the core's RUNs (a thread per RUN cost more than the run itself
//! for a syscall), so that the session's thread reads INTERRUPT meanwhile.
//!
//! Threads: the session's thread `dispatch`es a RUN while the core is idle
//! (`busy` false) and reads `busy`; the runner's thread runs it and sends
//! the EVENT (or an ERROR). `state` hands the RUN over: 0 idle, 1 a RUN in
//! `body`, 2 quit. `body` and the core belong to the session's thread while
//! `busy` is false, to the runner's thread while it is true.

const std = @import("std");
const proto = @import("proto.zig");
const exec = @import("exec.zig");
const log = @import("log.zig").log;

pub const Runner = struct {
    gpa: std.mem.Allocator,
    io: std.Io,
    core: *exec.Core,
    chan: u16,
    sink: exec.Sink,
    /// The session's RUNs in flight (its teardown waits for 0).
    inflight: *std.atomic.Value(u32),
    busy: std.atomic.Value(bool) = .init(false),
    body: std.ArrayList(u8) = .empty,
    state: std.atomic.Value(u32) = .init(0),
    thread: std.Thread = undefined,

    pub fn start(gpa: std.mem.Allocator, io: std.Io, core: *exec.Core, chan: u16, sink: exec.Sink, inflight: *std.atomic.Value(u32)) !*Runner {
        const r = try gpa.create(Runner);
        errdefer gpa.destroy(r);
        r.* = .{ .gpa = gpa, .io = io, .core = core, .chan = chan, .sink = sink, .inflight = inflight };
        r.thread = try std.Thread.spawn(.{}, loop, .{r});
        return r;
    }

    /// Whether a RUN is on the runner's thread.
    pub fn isBusy(r: *const Runner) bool {
        return r.busy.load(.acquire);
    }

    /// Hands a RUN's body (after its header) to the runner (not busy).
    pub fn dispatch(r: *Runner, body: []const u8) !void {
        std.debug.assert(!r.isBusy());
        r.body.clearRetainingCapacity();
        try r.body.appendSlice(r.gpa, body);
        // An interrupt from before this RUN is stale (the client checks its
        // CPU's pending word before it sends a RUN).
        @atomicStore(u32, r.core.irq, 0, .monotonic);
        r.busy.store(true, .monotonic);
        _ = r.inflight.fetchAdd(1, .acq_rel);
        r.state.store(1, .release);
        r.io.futexWake(u32, &r.state.raw, 1);
    }

    /// Ends the thread (after the RUN in flight) and frees the runner.
    pub fn quit(r: *Runner) void {
        r.state.store(2, .release);
        r.io.futexWake(u32, &r.state.raw, 1);
        r.thread.join();
        r.body.deinit(r.gpa);
        r.gpa.destroy(r);
    }

    fn loop(r: *Runner) void {
        var out: proto.Builder = .{ .gpa = r.gpa };
        defer out.deinit();
        while (true) {
            var st = r.state.load(.acquire);
            while (st == 0) {
                r.io.futexWaitUncancelable(u32, &r.state.raw, 0);
                st = r.state.load(.acquire);
            }
            if (st == 2) {
                r.core.threadExit();
                return;
            }
            r.runOne(&out);
        }
    }

    fn runOne(r: *Runner, out: *proto.Builder) void {
        defer _ = r.inflight.fetchSub(1, .acq_rel);
        const result = r.core.run(r.io, r.body.items, out, r.chan, r.sink);
        // Idle before the answer: the client sends its next RUN as soon as it
        // has it, and that RUN's dispatch must not be undone here.
        _ = r.state.cmpxchgStrong(1, 0, .release, .monotonic);
        r.busy.store(false, .release);
        result catch |err| {
            log("run: {s}", .{@errorName(err)});
            out.errorFrame(.unavailable, r.chan, @errorName(err)) catch return;
        };
        r.sink.send(r.sink.ctx, out.list.items) catch {};
    }
};
