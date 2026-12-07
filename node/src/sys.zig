// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//! A raw Linux system call's result (std.os.linux) as a value or an error,
//! for the streams' poll loops and the sandbox's fork.

const std = @import("std");

pub fn sys(rc: usize) error{SystemCall}!usize {
    return switch (std.os.linux.errno(rc)) {
        .SUCCESS => rc,
        else => error.SystemCall,
    };
}
