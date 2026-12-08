// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A stand-in for kwdisplay (node/DISPLAY.md) on a unix socket, for a
// loopback kwnode's `display = "unix:PATH"`: each connection is a
// FakeDisplaySession that collects the tab's records and sends kwdisplay's
// (built with the helpers below). test/kwnode-display.test.ts and
// test/macapps-check.mjs use it.

import { createServer, type Server, type Socket } from "node:net";
import { rmSync } from "node:fs";

/** A record: `u32 length` (type and payload), `u8 type`, the payload. */
export function rec(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
	const r = new Uint8Array(5 + payload.length);
	new DataView(r.buffer).setUint32(0, payload.length + 1, true);
	r[4] = type;
	r.set(payload, 5);
	return r;
}

export const jsonRec = (type: number, v: unknown): Uint8Array => rec(type, new TextEncoder().encode(JSON.stringify(v)));

/** VIDEO_FRAME's payload. */
export function videoFrame(stream: number, key: boolean, captured: number, dirty: { x: number; y: number; w: number; h: number }[], data: Uint8Array): Uint8Array {
	const b = new Uint8Array(15 + 8 * dirty.length + data.length), v = new DataView(b.buffer);
	v.setUint32(0, stream, true);
	b[4] = key ? 1 : 0;
	v.setFloat64(5, captured, true);
	v.setUint16(13, dirty.length, true);
	dirty.forEach((r, i) => [r.x, r.y, r.w, r.h].forEach((x, k) => v.setUint16(15 + 8 * i + 2 * k, x, true)));
	b.set(data, 15 + 8 * dirty.length);
	return b;
}

/** TILE's payload. */
export function tile(stream: number, x: number, y: number, w: number, h: number, png: Uint8Array): Uint8Array {
	const b = new Uint8Array(13 + png.length), v = new DataView(b.buffer);
	v.setUint32(0, stream, true);
	[x, y, w, h].forEach((n, i) => v.setUint16(4 + 2 * i, n, true));
	b[12] = 1;
	b.set(png, 13);
	return b;
}

/** CURSOR's payload (shown). */
export function cursor(hotX: number, hotY: number, scale: number, png: Uint8Array): Uint8Array {
	const b = new Uint8Array(6 + png.length), v = new DataView(b.buffer);
	b[0] = 1;
	v.setUint16(1, hotX, true);
	v.setUint16(3, hotY, true);
	b[5] = scale;
	b.set(png, 6);
	return b;
}

/** AUDIO's payload. */
export function audio(stream: number, captured: number, packet: Uint8Array): Uint8Array {
	const b = new Uint8Array(12 + packet.length), v = new DataView(b.buffer);
	v.setUint32(0, stream, true);
	v.setFloat64(4, captured, true);
	b.set(packet, 12);
	return b;
}

export class FakeDisplaySession {
	readonly socket: Socket;
	readonly records: { type: number; payload: Uint8Array }[] = [];
	#buf = new Uint8Array(0);
	#waiters: { type: number; from: number; resolve: (p: Uint8Array) => void }[] = [];
	ended = false;
	readonly end: Promise<void>;

	constructor(socket: Socket) {
		this.socket = socket;
		this.end = new Promise((r) => socket.on("close", () => { this.ended = true; r(); }));
		socket.on("error", () => {});
		socket.on("data", (d: Buffer) => {
			const b = new Uint8Array(this.#buf.length + d.length);
			b.set(this.#buf);
			b.set(d, this.#buf.length);
			let o = 0;
			while (b.length - o >= 5) {
				const n = new DataView(b.buffer, o, 4).getUint32(0, true);
				if (b.length - o < 4 + n) break;
				const r = { type: b[o + 4]!, payload: b.slice(o + 5, o + 4 + n) };
				this.records.push(r);
				o += 4 + n;
			}
			this.#buf = b.slice(o);
			for (const w of [...this.#waiters]) {
				const i = this.records.findIndex((r, k) => k >= w.from && r.type === w.type);
				if (i >= 0) {
					this.#waiters.splice(this.#waiters.indexOf(w), 1);
					w.resolve(this.records[i]!.payload);
				}
			}
		});
	}

	/** The first record of `type` at or after index `from` (default: any so far). */
	waitFor(type: number, from = 0, ms = 10_000): Promise<Uint8Array> {
		const i = this.records.findIndex((r, k) => k >= from && r.type === type);
		if (i >= 0) return Promise.resolve(this.records[i]!.payload);
		return new Promise((resolve, reject) => {
			const w = { type, from, resolve: (p: Uint8Array) => { clearTimeout(t); resolve(p); } };
			const t = setTimeout(() => {
				this.#waiters.splice(this.#waiters.indexOf(w), 1);
				reject(new Error(`no record 0x${type.toString(16)} within ${ms} ms`));
			}, ms);
			this.#waiters.push(w);
		});
	}

	json<T>(payload: Uint8Array): T {
		return JSON.parse(new TextDecoder().decode(payload)) as T;
	}

	send(r: Uint8Array): void {
		if (!this.ended) this.socket.write(r);
	}
}

export class FakeKwdisplay {
	readonly path: string;
	readonly server: Server;
	readonly sessions: FakeDisplaySession[] = [];
	onSession?: (s: FakeDisplaySession) => void;
	#next: ((s: FakeDisplaySession) => void)[] = [];

	private constructor(path: string, server: Server) {
		this.path = path;
		this.server = server;
	}

	static async listen(path: string): Promise<FakeKwdisplay> {
		rmSync(path, { force: true });
		const server = createServer();
		const k = new FakeKwdisplay(path, server);
		server.on("connection", (sock) => {
			const s = new FakeDisplaySession(sock);
			k.sessions.push(s);
			k.onSession?.(s);
			for (const f of k.#next.splice(0)) f(s);
		});
		await new Promise<void>((r) => server.listen(path, r));
		return k;
	}

	/** The next connection (or the first one, if it came already and no one took it). */
	session(ms = 10_000): Promise<FakeDisplaySession> {
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error("kwdisplay got no connection")), ms);
			this.#next.push((s) => { clearTimeout(t); resolve(s); });
		});
	}

	close(): void {
		for (const s of this.sessions) s.socket.destroy();
		this.server.close();
		rmSync(this.path, { force: true });
	}
}
