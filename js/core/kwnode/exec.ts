// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// EXEC streams from the client's side (node/PROTOCOL.md, Remote
// execution): the request, the messages each way, and a program's end.
// kwrun (commands/kwrun.ts), kwapp's sessions (app.ts) and execOnNode()
// use it. One stream, one program; the caller owns the stream and closes
// it on every path (the node hangs the program up when it closes).

import type { KwNode, KwNodeStream } from "../kwnode.ts";
import { ByteQueue } from "./bytes.ts";

/** Client to node. */
export const EXEC_STDIN = 1, EXEC_EOF = 2, EXEC_SIGNAL = 3;
/** Node to client. */
export const EXEC_STDOUT = 1, EXEC_STDERR = 2, EXEC_EXIT = 3, EXEC_ERROR = 4;

/** A standard PATH for programs on a node. */
export const EXEC_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface ExecRequest {
	argv: string[];
	/** The whole environment. */
	env: Record<string, string>;
	/** Under /kw; the node uses /kw for anything else. */
	cwd: string;
	tty?: boolean;
	cols?: number;
	rows?: number;
}

/** How a program ended: its exit status, the signal that killed it, an error the node gave instead (it did not start, ...), or the stream ended first. */
export type ExecEnd = { status: number } | { signal: number } | { error: string };

/** The request: `u32 length` and its JSON. */
export function execRequest(req: ExecRequest): Uint8Array {
	const json = new TextEncoder().encode(JSON.stringify(req));
	const m = new Uint8Array(4 + json.length);
	new DataView(m.buffer).setUint32(0, json.length, true);
	m.set(json, 4);
	return m;
}

/** A message: `u8 type, u32 length, payload`. */
export function execMessage(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
	const m = new Uint8Array(5 + payload.length);
	m[0] = type;
	new DataView(m.buffer).setUint32(1, payload.length, true);
	m.set(payload, 5);
	return m;
}

const utf8 = new TextDecoder();

/**
 * Reads the node's messages to the stream's end: stdout and stderr to
 * `out` (awaited, so a slow consumer stops the reading), and how the
 * program ended. Payloads are views of the chunks read.
 */
export async function readExec(readable: ReadableStream<Uint8Array>, out: { stdout?(b: Uint8Array): unknown; stderr?(b: Uint8Array): unknown }): Promise<ExecEnd> {
	let end: ExecEnd = { error: "the stream ended before the program's exit" };
	const q = new ByteQueue();
	for await (const chunk of readable as unknown as AsyncIterable<Uint8Array>) {
		q.push(chunk);
		for (let r = q.record(true); r; r = q.record(true)) {
			const p = r.payload;
			if (r.type === EXEC_STDOUT) await out.stdout?.(p);
			else if (r.type === EXEC_STDERR) await out.stderr?.(p);
			else if (r.type === EXEC_EXIT && p.length >= 2) end = p[0] === 0 ? { status: p[1]! } : { signal: p[1]! };
			else if (r.type === EXEC_ERROR) end = { error: utf8.decode(p) };
		}
	}
	return end;
}

/** Runs `argv` in `cwd` on `node` to its end, with no stdin and its output dropped (mkdir -p). */
export async function execOnNode(node: KwNode, argv: string[], cwd: string): Promise<ExecEnd> {
	const s: KwNodeStream = await node.openStream("exec", execRequest({ argv, env: { PATH: EXEC_PATH }, cwd }));
	try {
		const w = s.writable.getWriter();
		await w.write(execMessage(EXEC_EOF));
		w.releaseLock();
		return await readExec(s.readable, {});
	} finally {
		s.close();
	}
}

/** Runs `argv` on the node (no stdin) and gives its output, decoded, and how it ended. */
export async function execOutput(node: KwNode, argv: string[], o: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ end: ExecEnd; stdout: string; stderr: string }> {
	const s = await node.openStream("exec", execRequest({ argv, env: { PATH: EXEC_PATH, ...o.env }, cwd: o.cwd ?? "/kw" }));
	try {
		await s.writable.getWriter().write(execMessage(EXEC_EOF));
		const out: Uint8Array[] = [], err: Uint8Array[] = [];
		const end = await readExec(s.readable, { stdout: (b) => out.push(b.slice()), stderr: (b) => err.push(b.slice()) });
		const text = (parts: Uint8Array[]) => {
			const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
			let o = 0;
			for (const p of parts) { all.set(p, o); o += p.length; }
			return new TextDecoder().decode(all);
		};
		return { end, stdout: text(out), stderr: text(err) };
	} finally {
		s.close();
	}
}
