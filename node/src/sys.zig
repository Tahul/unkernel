// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A raw system call's result (os.zig: std.os.linux's convention on every
//! platform) as a value or an error, for the streams' poll loops and the
//! sandbox's fork.

const std = @import("std");
const os = @import("os.zig");

pub fn sys(rc: usize) error{SystemCall}!usize {
    return switch (os.errno(rc)) {
        .SUCCESS => rc,
        else => error.SystemCall,
    };
}
