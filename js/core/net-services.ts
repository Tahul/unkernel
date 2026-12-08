// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host's TCP services at 10.0.2.4 and its other served addresses
// (NetStack.serve()) in worker mode: the NetStack runs in the kernel worker,
// the services on its owner (a kwnode's streams, kwnode/service.ts). Each guest
// connection crosses as messages, its bytes copied and transferred, in
// order (one MessagePort). Back-pressure crosses too: the owner reports its
// connection's `buffered` when it passes BUFFERED_REPORT and again at each
// drain, so the worker's NetStack closes and opens the guest's window as
// inline. Each side drops a connection's messages once it closed it.

import { ip4, networkService, parseNetwork, serveNetwork, type NetConnection, type NetConnectionEvents, type NetService, type NetStack, type ServedNetwork } from "./net.ts";

/** Worker -> owner: a guest connection to a served address and port, and what the guest's side does to it. */
export type NetServiceUp =
	| { t: "net-open"; id: number; address: string; port: number }
	| { t: "net-op"; id: number; op: "write" | "end" | "destroy" | "pause" | "resume"; data?: Uint8Array };

/** Owner -> worker: a port (0: any) of an address (or a network, "A.B.C.D/LEN") served or no more, and a connection's events. */
export type NetServiceDown =
	| { t: "net-serve"; address: string; port: number; on: boolean }
	| { t: "net-event"; id: number; ev: "connect" | "data" | "end" | "drain" | "buffered" | "close"; data?: Uint8Array; error?: string; buffered?: number };

/** The owner's `buffered` above which it tells the worker (and the worker's NetStack shrinks the guest's window). */
export const BUFFERED_REPORT = 64 << 10;

type Post<M> = (m: M, transfer?: ArrayBuffer[]) => void;

const copy = (d: Uint8Array): [Uint8Array, ArrayBuffer[]] => {
	const b = d.slice();
	return [b, [b.buffer]];
};

/** The worker's side: serves the owner's ports on the worker's NetStack. */
export class NetServiceWorker {
	#post: Post<NetServiceUp>;
	/** Each connection's events, and the owner's last report of its `buffered`. */
	#conns = new Map<number, { ev: NetConnectionEvents; buffered: number }>();
	#next = 0;

	constructor(post: Post<NetServiceUp>) {
		this.#post = post;
	}

	receive(stack: NetStack | undefined, m: NetServiceDown): void {
		if (m.t === "net-serve") {
			stack?.serve(m.port, m.on ? (ev, port, address) => this.#open(address, port, ev) : null, m.address);
			return;
		}
		const c = this.#conns.get(m.id);
		if (!c) return;
		const ev = c.ev;
		if (m.ev === "connect") ev.onConnect();
		else if (m.ev === "data") ev.onData(m.data!);
		else if (m.ev === "end") ev.onEnd();
		else if (m.ev === "buffered") c.buffered = m.buffered ?? 0;
		else if (m.ev === "drain") {
			c.buffered = m.buffered ?? 0;
			ev.onDrain();
		} else {
			this.#conns.delete(m.id);
			ev.onClose(m.error === undefined ? null : new Error(m.error));
		}
	}

	#open(address: string, port: number, ev: NetConnectionEvents): NetConnection {
		const id = ++this.#next;
		const c = { ev, buffered: 0 };
		this.#conns.set(id, c);
		this.#post({ t: "net-open", id, address, port });
		const op = (o: "end" | "pause" | "resume") => () => {
			if (this.#conns.has(id)) this.#post({ t: "net-op", id, op: o });
		};
		return {
			write: (d) => {
				if (!this.#conns.has(id)) return;
				const [data, transfer] = copy(d);
				this.#post({ t: "net-op", id, op: "write", data }, transfer);
			},
			end: op("end"),
			destroy: () => {
				if (this.#conns.delete(id)) this.#post({ t: "net-op", id, op: "destroy" });
			},
			pause: op("pause"),
			resume: op("resume"),
			get buffered() {
				return c.buffered;
			},
		};
	}
}

/** The owner's side: its services, for the worker's NetStack. */
export class NetServiceOwner {
	#post: Post<NetServiceDown>;
	/** By `address:port` (port 0: the address's other ports). */
	#services = new Map<string, NetService>();
	#networks: (ServedNetwork & { service: NetService })[] = [];
	#conns = new Map<number, NetConnection>();
	/** The connections whose events go to the worker: from before their service's call (it may connect or close in it) to their close. */
	#live = new Set<number>();
	/** The connections whose `buffered` the worker was last told is above BUFFERED_REPORT. */
	#high = new Set<number>();

	constructor(post: Post<NetServiceDown>) {
		this.#post = post;
	}

	serve(port: number, service: NetService | null, address: string): void {
		const n = parseNetwork(address);
		if (n) this.#networks = serveNetwork(this.#networks, n, service && { ...n, service });
		else if (service) this.#services.set(`${address}:${port}`, service);
		else this.#services.delete(`${address}:${port}`);
		this.#post({ t: "net-serve", address, port, on: !!service });
	}

	receive(m: NetServiceUp): void {
		if (m.t === "net-open") {
			const service = this.#services.get(`${m.address}:${m.port}`) ?? this.#services.get(`${m.address}:0`) ?? networkService(this.#networks, ip4(m.address));
			if (!service) return this.#post({ t: "net-event", id: m.id, ev: "close", error: `nothing serves ${m.address}:${m.port}` });
			const id = m.id;
			const event = (ev: "connect" | "end") => () => {
				if (this.#live.has(id)) this.#post({ t: "net-event", id, ev });
			};
			this.#live.add(id);
			const c = service({
				onConnect: event("connect"),
				onData: (d) => {
					if (!this.#live.has(id)) return;
					const [data, transfer] = copy(d);
					this.#post({ t: "net-event", id, ev: "data", data }, transfer);
				},
				onEnd: event("end"),
				onDrain: () => {
					if (!this.#live.has(id)) return;
					this.#high.delete(id);
					this.#post({ t: "net-event", id, ev: "drain", buffered: this.#conns.get(id)?.buffered ?? 0 });
				},
				onClose: (err) => {
					this.#high.delete(id);
					this.#conns.delete(id);
					if (this.#live.delete(id)) this.#post({ t: "net-event", id, ev: "close", ...(err && { error: err.message }) });
				},
			}, m.port, m.address);
			// (closed already in its call: nothing to keep)
			if (this.#live.has(id)) this.#conns.set(id, c);
			return;
		}
		const c = this.#conns.get(m.id);
		if (!c) return;
		if (m.op === "write") {
			c.write(m.data!);
			if (c.buffered > BUFFERED_REPORT && !this.#high.has(m.id)) {
				this.#high.add(m.id);
				this.#post({ t: "net-event", id: m.id, ev: "buffered", buffered: c.buffered });
			}
		} else if (m.op === "end") c.end();
		else if (m.op === "pause") c.pause();
		else if (m.op === "resume") c.resume();
		else {
			this.#conns.delete(m.id);
			this.#live.delete(m.id);
			this.#high.delete(m.id);
			c.destroy();
		}
	}

	/** The kernel exited: every connection ends. */
	close(): void {
		// Emptied first: a connection's close posts nothing to the exited kernel.
		this.#live.clear();
		this.#high.clear();
		const conns = [...this.#conns.values()];
		this.#conns.clear();
		for (const c of conns) c.destroy();
		this.#services.clear();
		this.#networks = [];
	}
}
