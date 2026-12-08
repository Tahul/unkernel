// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest TCP connection as a node's SERVICE stream (node/PROTOCOL.md,
// Services): NetStack.serve()'s NetConnection on one side, the stream on
// the other. The guest's bytes wait for the node's socket (`buffered`
// shrinks the guest's window, onDrain opens it again); the node's are
// read only while the guest's side is not paused. The stream is closed on
// every path: the guest's FIN half-closes it, a reset or an error ends it.
// The node's connection comes from a ServiceNode, which connects again when
// it is lost: a guest connection made after the node came back (NFS's own
// reconnect, the next docker command) works without a reboot.

import { KwNode, type KwNodeStream } from "../kwnode.ts";
import type { NetConnection, NetConnectionEvents } from "../net.ts";

/** Guest bytes waiting for the node's socket (`buffered`) below which the guest's window opens again (onDrain). */
const DRAIN_AT = 64 << 10;

/** Waits between connection attempts to a lost node: doubling from the first, at most the last. */
const RECONNECT_MS = [500, 10_000];

/**
 * A node's connection for its streams (services, GPU renderers): the one the
 * guest started with, then, once that is lost, a new one with a lease of its
 * own (streams need a lease), made when a guest connection asks for it, at
 * most one attempt at a time and none sooner than its backoff allows. A loss
 * and a return are logged once each, however many guest connections fail
 * meanwhile.
 */
export class ServiceNode {
	#node: KwNode;
	#url: string;
	#log: (msg: string) => void;
	#connecting: Promise<KwNode> | null = null;
	#retryAt = 0;
	#waitMs = RECONNECT_MS[0]!;
	#closed = false;
	/** The loss was logged (until the node is back). */
	#lost = false;
	/** onLease() callbacks. */
	#leaseFns: ((id: number) => void)[] = [];

	constructor(node: KwNode, url: string, log: (msg: string) => void) {
		this.#node = node;
		this.#url = url;
		this.#log = log;
	}

	get name(): string {
		return this.#node.offer.name;
	}

	/** Calls `fn` with the id of the lease its streams run under: now, and again after each reconnection. */
	onLease(fn: (id: number) => void): void {
		this.#leaseFns.push(fn);
		const id = this.#node.lease_?.id;
		if (id !== undefined) fn(id);
	}

	/** A SERVICE stream `name` on a live connection (a new one if the node was lost). */
	async open(name: string): Promise<KwNodeStream> {
		return (await this.#live()).openStream("service", name);
	}

	/** Shared volume `name`'s changes (a WATCH stream), likewise. */
	async watch(name: string): Promise<KwNodeStream> {
		return (await this.#live()).openStream("watch", name);
	}

	/** A stream to the node's Vulkan or vtest renderer, likewise. */
	async gpu(kind: "vk" | "gl"): Promise<KwNodeStream> {
		return (await this.#live()).openStream(kind);
	}

	/** Ends the connection it made (the first one is the guest's to close). */
	close(): void {
		this.#closed = true;
		void this.#connecting?.then((n) => n.close(), () => {});
	}

	async #live(): Promise<KwNode> {
		if (!this.#node.closed) return this.#node;
		if (this.#closed) throw new Error("closed");
		if (!this.#lost) {
			this.#lost = true;
			this.#log(`[host] kwnode ${this.name}: lost; its streams connect again when it is back`);
		}
		if (this.#connecting) return this.#connecting;
		if (Date.now() < this.#retryAt) throw new Error(`kwnode ${this.name} is unreachable`);
		this.#connecting = (async () => {
			const n = await KwNode.connect(this.#url, { client: "unkernel services" });
			await n.lease({ cores: 0 }).catch((e: unknown) => {
				n.close();
				throw e;
			});
			return n;
		})();
		try {
			const n = await this.#connecting;
			if (this.#closed) {
				n.close();
				throw new Error("closed");
			}
			this.#node = n;
			this.#waitMs = RECONNECT_MS[0]!;
			this.#lost = false;
			this.#log(`[host] kwnode ${this.name}: its services are back`);
			for (const fn of this.#leaseFns) fn(n.lease_!.id);
			return n;
		} catch (e) {
			this.#retryAt = Date.now() + this.#waitMs;
			this.#waitMs = Math.min(this.#waitMs * 2, RECONNECT_MS[1]!);
			throw e;
		} finally {
			this.#connecting = null;
		}
	}
}

/** A guest TCP connection (NetStack.serve()) as the node's SERVICE stream `name`. */
export function serviceConnection(node: ServiceNode, name: string, ev: NetConnectionEvents): NetConnection {
	let stream: KwNodeStream | undefined;
	let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
	let dead = false, paused = false;
	let wake: (() => void) | null = null;
	/** The guest's bytes written and not yet sent (a stream write resolves once the node's socket took it). */
	let pending = 0;
	let high = false;
	const finish = (err: Error | null) => {
		if (dead) return;
		dead = true;
		wake?.();
		stream?.close();
		if (!err) ev.onEnd();
		ev.onClose(err);
	};
	node.open(name).then(async (s) => {
		if (dead) return s.close();
		stream = s;
		writer = s.writable.getWriter();
		ev.onConnect();
		const reader = s.readable.getReader();
		for (;;) {
			while (paused && !dead) await new Promise<void>((r) => (wake = r));
			if (dead) return reader.cancel();
			const { done, value } = await reader.read();
			if (dead) return;
			if (done) break;
			ev.onData(value);
		}
		finish(null);
	}).catch((e) => finish(e as Error));
	return {
		write: (d) => {
			if (dead || !writer) return;
			const n = d.length;
			pending += n;
			if (pending > DRAIN_AT) high = true;
			// A copy: the stack's bytes are a view of its frame.
			writer.write(d.slice()).then(() => {
				pending -= n;
				if (high && pending <= DRAIN_AT && !dead) {
					high = false;
					ev.onDrain();
				}
			}, (e: unknown) => finish(e as Error));
		},
		end: () => void writer?.close().catch(() => {}),
		destroy: () => {
			dead = true;
			wake?.();
			stream?.close();
		},
		pause: () => void (paused = true),
		resume: () => {
			paused = false;
			const w = wake;
			wake = null;
			w?.();
		},
		get buffered() {
			return pending;
		},
	};
}
