// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// EXEC streams (node/PROTOCOL.md, Remote execution) as the head uses them:
// the request, the node's messages, and a short program run to its end.

import type { KwNodeStream } from "../../js/core/kwnode.ts";
import { within } from "./deadline.ts";

/** Client to node. */
export const EXEC_STDIN = 1, EXEC_EOF = 2, EXEC_SIGNAL = 3, EXEC_RESIZE = 4;
/** Node to client. */
export const EXEC_STDOUT = 1, EXEC_STDERR = 2, EXEC_EXIT = 3, EXEC_ERROR = 4;
export const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface ExecRequest {
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	tty?: boolean;
	cols?: number;
	rows?: number;
}

/** An EXEC stream's request: `u32 length` and the JSON. */
export function execRequest(req: ExecRequest): Uint8Array {
	const json = new TextEncoder().encode(JSON.stringify({
		argv: req.argv, env: req.env, cwd: req.cwd, tty: !!req.tty, ...(req.cols && req.rows ? { cols: req.cols, rows: req.rows } : {}),
	}));
	const m = new Uint8Array(4 + json.length);
	new DataView(m.buffer).setUint32(0, json.length, true);
	m.set(json, 4);
	return m;
}

/** A message on the stream: `u8 type, u32 length, bytes`. */
export function execMessage(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
	const m = new Uint8Array(5 + payload.length);
	m[0] = type;
	new DataView(m.buffer).setUint32(1, payload.length, true);
	m.set(payload, 5);
	return m;
}

/** The node's messages on `stream`, until it ends (or fails). */
export async function* execMessages(stream: KwNodeStream): AsyncGenerator<{ type: number; data: Uint8Array }> {
	let q: Uint8Array = new Uint8Array(0);
	for await (const chunk of stream.readable as unknown as AsyncIterable<Uint8Array>) {
		q = q.length ? concat(q, chunk) : chunk;
		while (q.length >= 5) {
			const n = new DataView(q.buffer, q.byteOffset + 1, 4).getUint32(0, true);
			if (q.length < 5 + n) break;
			const type = q[0]!;
			const data = q.slice(5, 5 + n);
			q = q.subarray(5 + n);
			yield { type, data };
		}
	}
}

/** How a short program ended: its exit status (-1 if killed, or it did not start), its stdout. */
export interface RunResult {
	code: number;
	stdout: string;
	error?: string;
}

/** Runs `req` on a new EXEC stream to its end, stdin closed; rejects after `timeoutMs` (the stream opened, or not, in that time). */
export async function execRun(open: (request: Uint8Array) => Promise<KwNodeStream>, req: ExecRequest, timeoutMs: number): Promise<RunResult> {
	let s: KwNodeStream | undefined;
	const run = async () => {
		s = await open(execRequest(req));
		const w = s.writable.getWriter();
		await w.write(execMessage(EXEC_EOF));
		const out: Uint8Array[] = [];
		const r: RunResult = { code: -1, stdout: "" };
		for await (const m of execMessages(s)) {
			if (m.type === EXEC_STDOUT) out.push(m.data);
			else if (m.type === EXEC_EXIT && m.data.length >= 2) r.code = m.data[0] === 0 ? m.data[1]! : -1;
			else if (m.type === EXEC_ERROR) r.error = new TextDecoder().decode(m.data);
		}
		r.stdout = new TextDecoder().decode(out.length === 1 ? out[0] : out.reduce(concat, new Uint8Array(0)));
		return r;
	};
	const running = run();
	try {
		return await within(running, timeoutMs);
	} finally {
		s?.close();
		// A stream opened after the deadline is closed as it opens.
		running.then(() => s?.close(), () => s?.close());
	}
}

export function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const c = new Uint8Array(a.length + b.length);
	c.set(a);
	c.set(b, a.length);
	return c;
}
