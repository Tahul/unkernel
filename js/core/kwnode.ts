// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Client of a kwnode (node/README.md, node/PROTOCOL.md): a machine that
// rents its cores, memory and GPU to a guest, over one WebSocket.
//
//   const node = await KwNode.connect("ws://host:7443/#token=SECRET");
//   node.offer;                      // { name, cores, ramBytes, gpuVk, gpuGl, ... }
//   await node.lease({ cores: 0 });  // GPU only; cores come with remote CPUs
//
// kwnode-host.ts serves the guest's GPU ports from a node and leases its
// cores for remote CPUs; kwnode-cpu.ts runs one remote CPU. This file is
// the client alone (CPU threads load it).

export const KWNODE_VERSION = 1;

const T = {
	hello: 0x01, offer: 0x02, lease: 0x03, leased: 0x04, err: 0x05, ping: 0x06, pong: 0x07, join: 0x08, joined: 0x09,
	run: 0x10, event: 0x11, interrupt: 0x12, dirty: 0x13, sync: 0x14, synced: 0x15,
	blkRead: 0x30, blkData: 0x31, blkWrite: 0x32, blkDone: 0x33, blkDiscard: 0x34,
	open: 0x20, opened: 0x21, data: 0x22, close: 0x23,
} as const;
const KIND = { vk: 1, gl: 2, smi: 3 } as const;
/** Stream channels start above the cores' (a guest has at most 32 CPUs). */
const FIRST_STREAM = 0x100;
const MAX_DATA = 60 << 10;

export interface KwNodeOffer {
	name: string;
	/** "x86_64", "aarch64", ... */
	arch: string;
	cores: number;
	ramBytes: number;
	gpuVk: boolean;
	gpuGl: boolean;
	/** Its nvidia-smi, read-only (node/smi-relay.mjs). */
	gpuSmi: boolean;
	executor: "native" | "wasmtime";
}

export interface KwNodeLease {
	id: number;
	cores: number;
	ramBytes: number;
	/** What another connection presents to join this lease as one of its cores (KwNode.join). */
	key: bigint;
	/** The lease's swap store (KwNode.blkRead/blkWrite): its memory beyond the cores' page caches. */
	swapBytes: number;
}

export interface KwNodeOptions {
	/** Overrides the URL's `#token=`. */
	token?: string;
	/** Shown in the node's log. */
	client?: string;
	/** Simulated network, as KWNODE_NET: "rtt=40ms,jitter=5ms,bw=50mbit" (half the delay each way). */
	net?: string;
	/** Milliseconds to wait for the connection and the offer (default 10000). */
	timeout?: number;
}

export class KwNodeError extends Error {
	/** The node's error code (node/PROTOCOL.md, ERROR); 0 for transport failures. */
	readonly code: number;
	constructor(message: string, code: number) {
		super(message);
		this.name = "KwNodeError";
		this.code = code;
	}
}

/**
 * A stream to a node's renderer. Closing `writable` is a half-close (the
 * renderer reads EOF and may still answer); `readable` ends when the
 * renderer closes its side. close() ends both.
 */
export interface KwNodeStream {
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array>;
	close(): void;
}

class Writer {
	#b: number[] = [];
	constructor(t: number, chan: number) {
		this.u8(t).u8(0).u16(chan);
	}
	u8(v: number): this {
		this.#b.push(v & 0xff);
		return this;
	}
	u16(v: number): this {
		return this.u8(v).u8(v >> 8);
	}
	u32(v: number): this {
		return this.u16(v & 0xffff).u16(v >>> 16);
	}
	u64(v: number): this {
		return this.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32));
	}
	str(s: string): this {
		const b = new TextEncoder().encode(s);
		this.u16(b.length);
		for (const x of b) this.#b.push(x);
		return this;
	}
	bytes(): Uint8Array<ArrayBuffer> {
		return Uint8Array.from(this.#b);
	}
}

class Reader {
	readonly buf: Uint8Array;
	#v: DataView;
	#p = 4;
	constructor(buf: Uint8Array) {
		this.buf = buf;
		this.#v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	u8(): number {
		return this.#v.getUint8(this.#p++);
	}
	u16(): number {
		const v = this.#v.getUint16(this.#p, true);
		this.#p += 2;
		return v;
	}
	u32(): number {
		const v = this.#v.getUint32(this.#p, true);
		this.#p += 4;
		return v;
	}
	u64(): number {
		const lo = this.u32();
		return this.u32() * 2 ** 32 + lo;
	}
	u64big(): bigint {
		const lo = BigInt(this.u32());
		return (BigInt(this.u32()) << 32n) | lo;
	}
	str(): string {
		const n = this.u16();
		const s = new TextDecoder().decode(this.buf.subarray(this.#p, this.#p + n));
		this.#p += n;
		return s;
	}
}

function parseNet(s: string | undefined): { halfRttMs: number; jitterMs: number; bitsPerMs: number } {
	const n = { halfRttMs: 0, jitterMs: 0, bitsPerMs: 0 };
	for (const kv of (s ?? "").split(",")) {
		const [k, v = ""] = kv.split("=").map((x) => x.trim());
		const num = Number.parseFloat(v);
		if (!Number.isFinite(num)) continue;
		const ms = v.endsWith("us") ? num / 1000 : v.endsWith("ms") ? num : v.endsWith("s") ? num * 1000 : num / 1e6;
		if (k === "rtt") n.halfRttMs = ms / 2;
		if (k === "jitter") n.jitterMs = ms;
		if (k === "bw") n.bitsPerMs = (v.endsWith("gbit") ? num * 1e9 : v.endsWith("mbit") ? num * 1e6 : v.endsWith("kbit") ? num * 1e3 : num) / 1000;
	}
	return n;
}

/** A connection to one kwnode. */
export class KwNode {
	readonly offer: KwNodeOffer;
	lease_: KwNodeLease | null = null;
	#ws: WebSocket;
	#waiters: { types: number[]; resolve: (f: Uint8Array) => void; reject: (e: Error) => void }[] = [];
	#streams = new Map<number, { push: (b: Uint8Array) => void; end: () => void; opened?: (err?: Error) => void }>();
	#nextChan = FIRST_STREAM;
	/** DIRTY frames of a core's RUN or SYNC in progress. */
	#dirty = new Map<number, (f: Uint8Array) => void>();
	#net: ReturnType<typeof parseNet>;
	#sendChain: Promise<void> = Promise.resolve();
	#closed = false;

	private constructor(ws: WebSocket, offer: KwNodeOffer, net: ReturnType<typeof parseNet>) {
		this.#ws = ws;
		this.offer = offer;
		this.#net = net;
	}

	/** Connects, presents the token, and reads the node's offer. */
	static async connect(url: string, opts: KwNodeOptions = {}): Promise<KwNode> {
		const u = new URL(url);
		const token = opts.token ?? new URLSearchParams(u.hash.slice(1)).get("token") ?? "";
		u.hash = "";
		const ws = new WebSocket(u.href);
		ws.binaryType = "arraybuffer";
		const timeout = opts.timeout ?? 10000;
		const queue: Uint8Array[] = [];
		let wake: (() => void) | null = null;
		let failed: Error | null = null;
		ws.onmessage = (e) => {
			queue.push(new Uint8Array(e.data as ArrayBuffer));
			wake?.();
		};
		ws.onclose = () => {
			failed ??= new KwNodeError("the node closed the connection", 0);
			wake?.();
		};
		ws.onerror = () => {
			failed ??= new KwNodeError(`cannot connect to ${u.href}`, 0);
			wake?.();
		};
		const next = async (): Promise<Uint8Array> => {
			const deadline = Date.now() + timeout;
			while (!queue.length) {
				if (failed) throw failed;
				const left = deadline - Date.now();
				if (left <= 0) throw new KwNodeError(`no answer from ${u.href} within ${timeout} ms`, 0);
				await new Promise<void>((r) => {
					wake = r;
					setTimeout(r, left);
				});
				wake = null;
			}
			return queue.shift()!;
		};
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			const t = setTimeout(() => reject(new KwNodeError(`cannot connect to ${u.href} within ${timeout} ms`, 0)), timeout);
			ws.addEventListener("open", () => clearTimeout(t));
			ws.addEventListener("error", () => {
				clearTimeout(t);
				reject(new KwNodeError(`cannot connect to ${u.href}`, 0));
			});
		});
		const net = parseNet(opts.net);
		ws.send(new Writer(T.hello, 0).u16(KWNODE_VERSION).str(token).str(opts.client ?? "unkernel").bytes());
		const f = await next();
		if (f[0] === T.err) {
			ws.close();
			throw errorOf(f);
		}
		if (f[0] !== T.offer) throw new KwNodeError("unexpected answer to hello", 5);
		const r = new Reader(f);
		r.u16();
		const cores = r.u16();
		const flags = r.u32();
		const ramBytes = r.u64();
		const offer: KwNodeOffer = {
			cores, ramBytes, name: r.str(), arch: r.str(),
			gpuVk: !!(flags & 1), gpuGl: !!(flags & 2), gpuSmi: !!(flags & 16), executor: flags & 8 ? "wasmtime" : "native",
		};
		const node = new KwNode(ws, offer, net);
		ws.onmessage = (e) => node.#receive(new Uint8Array(e.data as ArrayBuffer));
		ws.onclose = () => node.#down(new KwNodeError("the node closed the connection", 0));
		for (const q of queue) node.#receive(q);
		return node;
	}

	#send(frame: Uint8Array<ArrayBuffer>): void {
		if (this.#closed) throw new KwNodeError("the connection is closed", 0);
		const n = this.#net;
		if (!n.halfRttMs && !n.jitterMs && !n.bitsPerMs) {
			this.#ws.send(frame);
			return;
		}
		const delay = n.halfRttMs + Math.random() * n.jitterMs + (n.bitsPerMs ? (frame.length * 8) / n.bitsPerMs : 0);
		this.#sendChain = this.#sendChain.then(() => new Promise<void>((r) => setTimeout(() => {
			if (!this.#closed) this.#ws.send(frame);
			r();
		}, delay)));
	}

	#request(frame: Uint8Array<ArrayBuffer>, types: number[]): Promise<Uint8Array> {
		return new Promise((resolve, reject) => {
			this.#waiters.push({ types, resolve, reject });
			try {
				this.#send(frame);
			} catch (e) {
				reject(e as Error);
			}
		});
	}

	#receive(f: Uint8Array): void {
		const t = f[0]!;
		const chan = f[2]! | (f[3]! << 8);
		if (chan >= FIRST_STREAM) {
			const s = this.#streams.get(chan);
			if (!s) return;
			if (t === T.opened) s.opened?.();
			else if (t === T.err) s.opened ? s.opened(errorOf(f)) : s.end();
			else if (t === T.data) s.push(f.slice(4));
			else if (t === T.close) s.end();
			return;
		}
		if (t === T.dirty) {
			this.#dirty.get(chan)?.(f);
			return;
		}
		const i = this.#waiters.findIndex((w) => w.types.includes(t) || t === T.err);
		if (i < 0) return;
		const [w] = this.#waiters.splice(i, 1);
		if (t === T.err) w!.reject(errorOf(f));
		else w!.resolve(f);
	}

	#down(e: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const w of this.#waiters) w.reject(e);
		this.#waiters = [];
		for (const s of this.#streams.values()) s.opened ? s.opened(e) : s.end();
		this.#streams.clear();
	}

	/** Round trip in milliseconds (a PING), including the simulated network. */
	async ping(): Promise<number> {
		const t0 = performance.now();
		await this.#request(new Writer(T.ping, 0).u64(Date.now()).bytes(), [T.pong]);
		return performance.now() - t0;
	}

	/** Leases cores and memory (0 cores: the GPU alone). One lease per node at a time. */
	async lease(want: { cores?: number; ramBytes?: number } = {}): Promise<KwNodeLease> {
		const f = await this.#request(new Writer(T.lease, 0).u16(want.cores ?? 0).u64(want.ramBytes ?? 0).bytes(), [T.leased]);
		const r = new Reader(f);
		this.lease_ = { id: r.u32(), cores: r.u16(), ramBytes: r.u64(), key: r.u64big(), swapBytes: r.u64() };
		return this.lease_;
	}

	/** Joins a lease another connection holds, as its core `core` (one connection per remote CPU). */
	async join(lease: { id: number; key: bigint }, core: number): Promise<void> {
		const w = new Writer(T.join, 0).u32(lease.id).u32(Number(lease.key & 0xffffffffn)).u32(Number(lease.key >> 32n)).u16(core);
		await this.#request(w.bytes(), [T.joined]);
	}

	/** @internal A RUN frame (built by kwnode-cpu.ts) and its EVENT; `dirty` gets the DIRTY frames before it. */
	run(frame: Uint8Array<ArrayBuffer>, dirty: (f: Uint8Array) => void): Promise<Uint8Array> {
		const chan = frame[2]! | (frame[3]! << 8);
		this.#dirty.set(chan, dirty);
		return this.#request(frame, [T.event]).finally(() => this.#dirty.delete(chan));
	}

	/** @internal SYNC core `chan`: its SYNCED (`u32 n, pages` after the header); the DIRTY frames go to `dirty`. */
	sync(chan: number, dirty?: (f: Uint8Array) => void): Promise<Uint8Array> {
		if (dirty) this.#dirty.set(chan, dirty);
		return this.#request(new Writer(T.sync, chan).bytes(), [T.synced]).finally(() => this.#dirty.delete(chan));
	}

	#blkId = 0;

	#blk(t: number, off: number, len: number, data?: Uint8Array): Promise<Uint8Array> {
		const w = new Writer(t, 0).u32(this.#blkId++ >>> 0).u64(off).u32(len).bytes();
		let frame: Uint8Array<ArrayBuffer> = w;
		if (data) {
			frame = new Uint8Array(w.length + data.length);
			frame.set(w);
			frame.set(data, w.length);
		}
		return this.#request(frame, [t === T.blkRead ? T.blkData : T.blkDone]).then((f) => {
			const status = new DataView(f.buffer, f.byteOffset + 8, 4).getInt32(0, true);
			if (status) throw new KwNodeError(`kwnode: swap I/O failed (${status})`, 0);
			return f.subarray(12);
		});
	}

	/** @internal The lease's swap store (kwnode-host.ts NodeSwapDisk). */
	blkRead(off: number, len: number): Promise<Uint8Array> {
		return this.#blk(T.blkRead, off, len);
	}

	/** @internal */
	blkWrite(off: number, data: Uint8Array): Promise<unknown> {
		return this.#blk(T.blkWrite, off, data.length, data);
	}

	/** @internal */
	blkDiscard(off: number, len: number): Promise<unknown> {
		return this.#blk(T.blkDiscard, off, len);
	}

	/** @internal Stops core `chan`'s RUN: it ends with KW_EV_INTERRUPT. */
	interrupt(chan: number): void {
		if (!this.#closed) this.#send(new Writer(T.interrupt, chan).bytes());
	}

	/** A byte stream to the node's Vulkan (vk/PROTOCOL.md) or vtest (gl/bridge) renderer, or its nvidia-smi relay. */
	async openStream(kind: "vk" | "gl" | "smi"): Promise<KwNodeStream> {
		const chan = this.#nextChan++;
		if (this.#nextChan > 0xffff) this.#nextChan = FIRST_STREAM;
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		let ended = false;
		const readable = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
		const end = () => {
			if (ended) return;
			ended = true;
			this.#streams.delete(chan);
			try {
				ctl.close();
			} catch {}
		};
		const opened = new Promise<void>((resolve, reject) => {
			this.#streams.set(chan, {
				push: (b) => !ended && ctl.enqueue(b),
				end,
				opened: (err) => {
					const s = this.#streams.get(chan);
					if (s) delete s.opened;
					if (err) {
						this.#streams.delete(chan);
						reject(err);
					} else resolve();
				},
			});
		});
		this.#send(new Writer(T.open, chan).u8(KIND[kind]).bytes());
		await opened;
		let sentClose = false;
		const halfClose = () => {
			if (sentClose || ended || this.#closed) return;
			sentClose = true;
			this.#send(new Writer(T.close, chan).bytes());
		};
		const close = () => {
			halfClose();
			end();
		};
		const writable = new WritableStream<Uint8Array>({
			write: (chunk) => {
				for (let o = 0; o < chunk.length; o += MAX_DATA) {
					const part = chunk.subarray(o, o + MAX_DATA);
					const frame = new Uint8Array(4 + part.length);
					frame.set([T.data, 0, chan & 0xff, chan >> 8]);
					frame.set(part, 4);
					this.#send(frame);
				}
			},
			close: halfClose,
			abort: close,
		});
		return { readable, writable, close };
	}

	/** Ends the connection (and with it the lease). */
	close(): void {
		this.#down(new KwNodeError("closed", 0));
		this.#ws.close();
	}
}

function errorOf(f: Uint8Array): KwNodeError {
	const r = new Reader(f);
	const code = r.u16();
	return new KwNodeError(`kwnode: ${r.str()}`, code);
}

