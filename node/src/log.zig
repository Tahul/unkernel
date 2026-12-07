// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! kwnode's log: one line on stderr per call, from any thread (std.debug's
//! lock keeps lines whole). Never a token: the start-up URL line is the
//! only one that holds it.

const std = @import("std");

pub fn log(comptime fmt: []const u8, args: anytype) void {
    if (@import("builtin").is_test) return;
    std.debug.print("kwnode: " ++ fmt ++ "\n", args);
}
