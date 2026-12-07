// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A stand-in kwnode on loopback for NodeLink's tests: the frames the head
// uses (node/PROTOCOL.md: HELLO/OFFER, LEASE/LEASED, PING/PONG, STATS,
// OPEN/OPENED/DATA/CLOSE), with EXEC streams answered by the probe's
// reports. `hang` stops every answer (a hung node), `answerLease: false`
// stops at the lease, drop() closes the connections, stop() the server.

import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { EXEC_STDOUT, execMessage } from "../exec.ts";
import { acceptWebSocket, type ServerSocket } from "../ws.ts";

const T = { hello: 0x01, offer: 0x02, lease: 0x03, leased: 0x04, ping: 0x06, pong: 0x07, open: 0x20, opened: 0x21, data: 0x22, close: 0x23, stats: 0x40, statsReply: 0x41 };

/** One probe report of 4 CPUs: `jiffies` in all so far, `busyShare` of them busy. */
export function probeReport(jiffies: number, busyShare: number): string {
	const idle = Math.round(jiffies * (1 - busyShare));
	return `nproc 4\nload 1.00\ncpu  ${jiffies - idle} 0 0 ${idle} 0 0 0 0 0 0\nMemTotal: 4000000 kB\nMemAvailable: 1000000 kB\nkwfs ext4\nend\n`;
}

export class FakeKwNode {
	hang = false;
	answerLease = true;
	exec = true;
	/** Cores and memory other guests' leases hold (STATS). */
	leases: { cores: number; ram: number }[] = [];
	connections = 0;
	port = 0;
	#server: Server | undefined;
	#sockets = new Set<ServerSocket>();

	async start(port = 0): Promise<void> {
		this.#server = createServer();
		this.#server.on("upgrade", (req, socket: Socket, head) => acceptWebSocket(req, socket, head, (ws) => this.#session(ws)));
		await new Promise<void>((r) => this.#server!.listen(port, "127.0.0.1", r));
		this.port = (this.#server.address() as AddressInfo).port;
	}

	get url(): string {
		return `ws://127.0.0.1:${this.port}/#token=t`;
	}

	/** Closes every connection (the node's process went). */
	drop(): void {
		for (const ws of this.#sockets) ws.close(1001);
	}

	async stop(): Promise<void> {
		this.drop();
		this.#server?.closeAllConnections();
		await new Promise((r) => this.#server?.close(r));
	}

	#session(ws: ServerSocket) {
		this.#sockets.add(ws);
		this.connections++;
		const send = (type: number, chan: number, payload: Uint8Array = new Uint8Array(0)) => {
			const f = new Uint8Array(4 + payload.length);
			f.set([type, 0, chan & 255, chan >> 8]);
			f.set(payload, 4);
			ws.send(f);
		};
		const streams = new Map<number, ReturnType<typeof setInterval>>();
		return {
			message: (m: string | Uint8Array) => {
				if (typeof m === "string" || this.hang) return;
				const type = m[0]!, chan = m[2]! | (m[3]! << 8);
				if (type === T.hello) {
					const name = new TextEncoder().encode("fake"), arch = new TextEncoder().encode("x86_64");
					const o = new Uint8Array(2 + 2 + 4 + 8 + 2 + name.length + 2 + arch.length);
					const d = new DataView(o.buffer);
					d.setUint16(2, 4, true);
					d.setUint32(4, this.exec ? 256 : 0, true);
					d.setBigUint64(8, 8n << 30n, true);
					d.setUint16(16, name.length, true);
					o.set(name, 18);
					d.setUint16(18 + name.length, arch.length, true);
					o.set(arch, 20 + name.length);
					send(T.offer, 0, o);
				} else if (type === T.lease) {
					if (!this.answerLease) return;
					const l = new Uint8Array(4 + 2 + 8 + 8 + 8);
					new DataView(l.buffer).setUint32(0, 1, true);
					send(T.leased, 0, l);
				} else if (type === T.ping) send(T.pong, 0, m.subarray(4));
				else if (type === T.stats) {
					const json = new TextEncoder().encode(JSON.stringify({ leases: this.leases, total: { DATA: { in_bytes: 100, out_bytes: 200 } } }));
					const r = new Uint8Array(4 + json.length);
					new DataView(r.buffer).setUint32(0, json.length, true);
					r.set(json, 4);
					send(T.statsReply, 0, r);
				} else if (type === T.open) {
					send(T.opened, chan);
					// An EXEC stream: the probe's reports, one every 20 ms, half of the CPUs busy.
					let jiffies = 1000;
					streams.set(chan, setInterval(() => {
						if (this.hang) return;
						jiffies += 100;
						send(T.data, chan, execMessage(EXEC_STDOUT, new TextEncoder().encode(probeReport(jiffies, 0.5))));
					}, 20));
				} else if (type === T.close) {
					clearInterval(streams.get(chan));
					streams.delete(chan);
					send(T.close, chan);
				}
			},
			close: () => {
				this.#sockets.delete(ws);
				for (const t of streams.values()) clearInterval(t);
			},
		};
	}
}
