// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A stand-in for the global WebSocket in the SDK's kwnode tests: each
// socket is a FakeSocket a test (or a FakeNode answering node/PROTOCOL.md)
// drives by hand. install() replaces globalThis.WebSocket until restore().

type Listener = (ev: { data?: unknown }) => void;

export class FakeSocket {
	static all: FakeSocket[] = [];
	/** Answers what the client sends (a fake node or head), set by install()'s `server`. */
	static server: ((s: FakeSocket, data: Uint8Array | string) => void) | undefined;
	readonly url: string;
	binaryType = "blob";
	bufferedAmount = 0;
	readyState = 0;
	sent: (Uint8Array | string)[] = [];
	closed = false;
	onopen: Listener | null = null;
	onmessage: Listener | null = null;
	onclose: Listener | null = null;
	onerror: Listener | null = null;
	#listeners = new Map<string, Set<Listener>>();

	constructor(url: string) {
		this.url = url;
		FakeSocket.all.push(this);
		setTimeout(() => {
			this.readyState = 1;
			this.#emit("open", {});
		}, 0);
	}

	addEventListener(type: string, fn: Listener): void {
		let s = this.#listeners.get(type);
		if (!s) this.#listeners.set(type, (s = new Set()));
		s.add(fn);
	}

	removeEventListener(type: string, fn: Listener): void {
		this.#listeners.get(type)?.delete(fn);
	}

	send(data: Uint8Array | string): void {
		if (this.closed) return;
		const copy = typeof data === "string" ? data : new Uint8Array(data);
		this.sent.push(copy);
		FakeSocket.server?.(this, copy);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.readyState = 3;
		setTimeout(() => this.#emit("close", {}), 0);
	}

	/** The server sends `data` (a binary message arrives as an ArrayBuffer). */
	message(data: Uint8Array | string): void {
		if (this.closed) return;
		this.#emit("message", { data: typeof data === "string" ? data : data.slice().buffer });
	}

	/** The server ends the connection. */
	serverClose(): void {
		if (this.closed) return;
		this.closed = true;
		this.#emit("close", {});
	}

	/** The binary frames sent, by type (node/PROTOCOL.md). */
	frames(type: number): Uint8Array[] {
		return this.sent.filter((m): m is Uint8Array => typeof m !== "string" && m[0] === type);
	}

	#emit(type: string, ev: { data?: unknown }): void {
		(this as unknown as Record<string, Listener | null>)[`on${type}`]?.(ev);
		for (const fn of this.#listeners.get(type) ?? []) fn(ev);
	}
}

const real = globalThis.WebSocket;

export function install(server?: (s: FakeSocket, data: Uint8Array | string) => void): void {
	FakeSocket.all = [];
	FakeSocket.server = server;
	(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
}

export function restore(): void {
	(globalThis as { WebSocket: unknown }).WebSocket = real;
	FakeSocket.server = undefined;
}

// --- node/PROTOCOL.md frames --------------------------------------------------------

export const T = { hello: 0x01, offer: 0x02, lease: 0x03, leased: 0x04, error: 0x05, ping: 0x06, pong: 0x07, open: 0x20, opened: 0x21, data: 0x22, close: 0x23 } as const;

export function frame(type: number, chan: number, ...parts: (Uint8Array | number[])[]): Uint8Array {
	const body = parts.flatMap((p) => [...p]);
	return Uint8Array.from([type, 0, chan & 0xff, chan >> 8, ...body]);
}

const le = (v: number, n: number) => Array.from({ length: n }, (_, i) => Math.floor(v / 2 ** (8 * i)) & 0xff);
const str = (s: string) => [...le(s.length, 2), ...new TextEncoder().encode(s)];

export function offer(o: { name?: string; cores?: number; flags?: number; ram?: number } = {}): Uint8Array {
	return frame(T.offer, 0, [...le(1, 2), ...le(o.cores ?? 2, 2), ...le(o.flags ?? 0, 4), ...le(o.ram ?? 2 ** 30, 8), ...str(o.name ?? "fake"), ...str("x86_64")]);
}

export function leased(id: number, cores: number, ram: number, swap: number): Uint8Array {
	return frame(T.leased, 0, [...le(id, 4), ...le(cores, 2), ...le(ram, 8), ...le(7, 8), ...le(swap, 8)]);
}

export const chanOf = (f: Uint8Array): number => f[2]! | (f[3]! << 8);

/**
 * A node: OFFER to a hello, LEASED to a lease, PONG to a ping, OPENED to an
 * OPEN (queued as a real node's answers are: after the client's send
 * returns). `opts.onFrame` sees every frame first and returns true when it
 * answered it itself.
 */
export function fakeNode(opts: { offer?: Parameters<typeof offer>[0]; onFrame?: (s: FakeSocket, f: Uint8Array) => boolean } = {}) {
	return (s: FakeSocket, data: Uint8Array | string) => {
		if (typeof data === "string") return;
		const f = data;
		queueMicrotask(() => {
			if (opts.onFrame?.(s, f)) return;
			if (f[0] === T.hello) s.message(offer(opts.offer));
			else if (f[0] === T.lease) s.message(leased(1, f[4]! | (f[5]! << 8), 0, 0));
			else if (f[0] === T.ping) s.message(frame(T.pong, 0, f.subarray(4)));
			else if (f[0] === T.open) s.message(frame(T.opened, chanOf(f)));
		});
	};
}
