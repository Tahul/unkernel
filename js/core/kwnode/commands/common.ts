// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the guest's node commands share (kwrun, kwrun through a head, kwtop,
// kwapp, nvidia-smi; commands.ts host commands): where a guest program
// runs on a node and with what environment, its end as the command's
// result, and their text output. Pure but for writing to the guest.

import type { HostCommandContext, HostCommandResult } from "../../commands.ts";
import { TTY_SIGNALS } from "../../tty.ts";
import { EXEC_PATH, type ExecEnd } from "../exec.ts";

/**
 * Where a guest process's program runs on a node, and its environment
 * (node/README.md, Remote execution): the guest's directory if it is under
 * /kw, else the user's home there, /kw/home/USER (`mkcwd`: to be made);
 * TERM, LANG, LC_* and KW_*, HOME and a standard PATH. USER (from the
 * guest's environment) names a directory: one that is not a plain name
 * gives way to the uid.
 */
export function execPlace(c: HostCommandContext): { env: Record<string, string>; cwd: string; mkcwd: boolean } {
	const named = c.env.USER || c.env.LOGNAME || "";
	const user = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(named) && named !== "." && named !== ".." ? named : c.uid === 0 ? "root" : String(c.uid);
	const home = `/kw/home/${user}`;
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(c.env)) if (k === "TERM" || k === "LANG" || k.startsWith("LC_") || k.startsWith("KW_")) env[k] = v;
	env.HOME = home;
	env.PATH = EXEC_PATH;
	const inKw = c.cwd === "/kw" || c.cwd.startsWith("/kw/");
	return { env, cwd: inKw ? c.cwd : home, mkcwd: !inKw };
}

/** A program killed by signal `signo` as a command's result: death by that signal (Linux's first 15, as TTY_SIGNALS lists them), else status 128 + N. */
export function signalResult(signo: number): HostCommandResult {
	return signo >= 1 && signo <= 15 ? { signal: TTY_SIGNALS[signo - 1] } : 128 + signo;
}

/** An EXEC program's end as kwrun's result: its status, its signal, or 255 with the node's error told (`tell`: the command's stderr). */
export async function execResult(end: ExecEnd, tell: (line: string) => Promise<unknown>): Promise<HostCommandResult> {
	if ("status" in end) return end.status;
	if ("signal" in end) return signalResult(end.signal);
	await tell(`kwrun: ${end.error}\n`).catch(() => {});
	return 255;
}

/** A signal by name (TERM, SIGTERM) or number. */
export function signalNumber(s: string): number | undefined {
	if (/^\d+$/.test(s)) return Number(s);
	const i = (TTY_SIGNALS as readonly string[]).indexOf(s.toUpperCase().replace(/^SIG/, ""));
	return i < 0 ? undefined : i + 1;
}

/** Writes `text` to the guest process's stderr (a guest that went is no error). */
export async function say(c: HostCommandContext, text: string): Promise<void> {
	const e = c.stderr.getWriter();
	await e.write(text).catch(() => {});
	e.releaseLock();
}

/** A usage error: `text` on stderr, status 2. */
export async function usage(c: HostCommandContext, text: string): Promise<number> {
	await say(c, text);
	return 2;
}

/** Runs `fn` when the guest process goes (Ctrl-C, killed), also if it went already; returns the undo. */
export function onAbort(c: HostCommandContext, fn: () => void): () => void {
	if (c.signal.aborted) {
		fn();
		return () => {};
	}
	c.signal.addEventListener("abort", fn, { once: true });
	return () => c.signal.removeEventListener("abort", fn);
}

/** Rows as aligned columns, the first a header. */
export function table(rows: string[][]): string {
	const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
	return rows.map((r) => r.map((x, i) => x.padEnd(w[i]!)).join("  ").trimEnd()).join("\n") + "\n";
}

export const gib = (b: number): string => `${(b / 2 ** 30).toFixed(1)} GiB`;
