// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The registry's file (node/head/README.md, Persistence): its format, an
// atomic write (a temporary file written, fsynced and renamed over the
// old one, then the directory fsynced) and a read that survives a file it
// cannot use: the file is kept aside as `NAME.corrupt-TIME` and the head
// starts with an empty registry, its next id salvaged from the text when
// it can be (ids are never reused). Synchronous: called from the event
// loop, at most every 100 ms, and at exit.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { KwHeadProgram, KwHeadStart } from "../../js/core/kwhead.ts";

/** A program as saved; `spec`: a supervised program's start request. */
export type SavedProgram = KwHeadProgram & { spec?: KwHeadStart };

export interface Saved {
	version: 1;
	/** The next program id. */
	next: number;
	programs: SavedProgram[];
}

/** The saved registry; undefined without a file, or with one it cannot use (then kept aside, and `next` salvaged if it can be). */
export function readState(path: string, log: (msg: string) => void): Saved | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`${path}: ${(e as Error).message}`);
	}
	let why: string;
	try {
		const s = JSON.parse(text) as Saved;
		why = s?.version !== 1 ? `version ${String(s?.version)}` : !Number.isSafeInteger(s.next) || s.next < 1 ? "no next id" : !Array.isArray(s.programs) ? "no programs" : "";
		if (!why) {
			const programs = s.programs.filter(valid);
			if (programs.length < s.programs.length) log(`registry: ${s.programs.length - programs.length} programs in ${path} unreadable, dropped`);
			return { version: 1, next: s.next, programs };
		}
	} catch (e) {
		why = (e as Error).message;
	}
	const aside = `${path}.corrupt-${Date.now()}`;
	renameSync(path, aside);
	const next = Number(/"next":(\d+)/.exec(text)?.[1] ?? 0);
	log(`registry: ${path} unusable (${why}): kept as ${aside}, starting empty${next ? ` at id ${next}` : ""}`);
	return next ? { version: 1, next, programs: [] } : undefined;
}

function valid(p: SavedProgram): boolean {
	return typeof p === "object" && p !== null && Number.isSafeInteger(p.id) && typeof p.state === "string" && typeof p.node === "string" &&
		Array.isArray(p.argv) && typeof p.started === "number" && typeof p.output === "number";
}

/** Replaces the file with `saved`, atomically and durably. */
export function writeState(path: string, saved: Saved): void {
	const tmp = `${path}.tmp`;
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeSync(fd, JSON.stringify(saved));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
	// The rename is durable once the directory is.
	const dir = openSync(dirname(path), "r");
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
}
