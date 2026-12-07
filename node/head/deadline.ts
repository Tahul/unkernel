// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A promise with a deadline: what the head asks a node never waits longer
// than its liveness allows.

export class DeadlineError extends Error {}

/** `p`'s result, or a DeadlineError ("no answer within MS ms") after `ms`; `p` is not cancelled. */
export async function within<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new DeadlineError(`no answer within ${ms} ms`)), ms)))]);
	} finally {
		clearTimeout(timer);
	}
}
