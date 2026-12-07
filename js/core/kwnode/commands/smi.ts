// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `nvidia-smi`: the node's own, through its relay
// (node/smi-relay.mjs, which allows only the flags that query, and
// documents the framing: the arguments, then `u8 type, u32 length,
// payload` records: 1 stdout, 2 stderr, 3 the exit status as an i32). Its
// output and status are the node's run's; the guest process going
// half-closes the stream, which stops that run.

import type { HostCommand } from "../../commands.ts";
import type { KwNode } from "../../kwnode.ts";
import { ByteQueue } from "../bytes.ts";
import { onAbort } from "./common.ts";

/** The relay's request: `u32 count`, then each argument as `u32 length, bytes`. */
function smiRequest(args: readonly string[]): Uint8Array {
	const enc = new TextEncoder();
	const parts = args.map((a) => enc.encode(a));
	const head = new Uint8Array(4 + parts.reduce((n, p) => n + 4 + p.length, 0));
	const dv = new DataView(head.buffer);
	dv.setUint32(0, parts.length, true);
	let o = 4;
	for (const p of parts) {
		dv.setUint32(o, p.length, true);
		head.set(p, o + 4);
		o += 4 + p.length;
	}
	return head;
}

export function nvidiaSmi(node: KwNode): HostCommand {
	return async (c) => {
		const s = await node.openStream("smi");
		const w = s.writable.getWriter();
		const unhook = onAbort(c, () => void w.close().catch(() => {}));
		const out = c.stdout.getWriter(), err = c.stderr.getWriter();
		const q = new ByteQueue();
		let status = 1;
		try {
			await w.write(smiRequest(c.args));
			for await (const chunk of s.readable as unknown as AsyncIterable<Uint8Array>) {
				q.push(chunk);
				for (let r = q.record(true); r; r = q.record(true)) {
					const p = r.payload;
					if (r.type === 1) await out.write(p);
					else if (r.type === 2) await err.write(p);
					else if (r.type === 3 && p.length === 4) status = new DataView(p.buffer, p.byteOffset, 4).getInt32(0, true);
				}
			}
		} finally {
			unhook();
			out.releaseLock();
			err.releaseLock();
			s.close();
		}
		return { exitCode: status & 255 };
	};
}
