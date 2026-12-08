// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Client of a kwnode (node/README.md, node/PROTOCOL.md): a machine that
// rents its cores, memory and GPU to a guest, over one WebSocket.
//
//   const node = await KwNode.connect("ws://host:7443/#token=SECRET");
//   node.offer;                      // { name, cores, ramBytes, gpuVk, gpuGl, ... }
//   await node.lease({ cores: 0 });  // GPU only; cores come with remote CPUs
//
// The client alone, self-contained: CPU threads load it, and so does the
// head (node/head, deployed with this file and kwhead.ts only). kwnode/
// holds what the guest's host does with nodes (kwnode/nodes.ts).
//
// One thread: a KwNode lives on the thread that connected it. Frames go
// out in the order they are sent (WebSocket.send, or one chain when the
// network is simulated). Answers are matched by type (the oldest waiter of
// that type; the node answers each connection's requests in order), swap
// answers by id, stream frames by channel. Stream writes wait while the
// socket holds more than WS_HIGH_WATER bytes (back-pressure to pipeTo()
// and writers); what the node sends is not flow-controlled (the protocol
// has no window), so a reader that falls behind buffers it here.

export const KWNODE_VERSION = 1;

const T = {
	hello: 0x01, offer: 0x02, lease: 0x03, leased: 0x04, error: 0x05, ping: 0x06, pong: 0x07, join: 0x08, joined: 0x09,
	run: 0x10, event: 0x11, interrupt: 0x12, dirty: 0x13, sync: 0x14, synced: 0x15,
	blkRead: 0x30, blkData: 0x31, blkWrite: 0x32, blkDone: 0x33, blkDiscard: 0x34, blkReadz: 0x35, blkDataz: 0x36, blkWritez: 0x37,
	open: 0x20, opened: 0x21, data: 0x22, close: 0x23,
	stats: 0x40, statsReply: 0x41,
	volumes: 0x50, volumeList: 0x51, claim: 0x52, claimed: 0x53, vread: 0x54, vdata: 0x55, vwrite: 0x56, vdone: 0x57, vflush: 0x58, vdiscard: 0x59, release: 0x5a,
} as const;
/** node/PROTOCOL.md's frame names by type (blkReadz: BLK_READZ). */
const NAMES = new Map<number, string>(Object.entries(T).map(([k, v]) => [v, k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()]));
const KIND = { vk: 1, gl: 2, smi: 3, frames: 4, exec: 5, service: 6, watch: 7, display: 8 } as const;
type StreamKind = keyof typeof KIND;
const EVENT = [T.event];
/** Stream channels start above the cores' (a guest has at most 32 CPUs). */
const FIRST_STREAM = 0x100;
const MAX_DATA = 60 << 10;
/** A stream write waits while the socket holds more than this, until it holds half of it (polled: WebSocket has no drain event). */
export const WS_HIGH_WATER = 1 << 20;
const DRAIN_POLL_MS = 4;

/**
 * A connection's traffic counters (KwNodeOptions.counters; trafficOf()):
 * per frame type `sent, sent bytes, received, received bytes`, then the
 * RUNs answered and their milliseconds from RUN sent to EVENT received,
 * the swap's bytes read and written before packing, then per stream kind
 * (KIND) its DATA as per frame type.
 */
const C_RUNS = 256 * 4, C_RUN_MS = C_RUNS + 1, C_SWAP_READ = C_RUNS + 2, C_SWAP_WRITE = C_RUNS + 3, C_STREAMS = C_RUNS + 4;
export const KWNODE_COUNTERS = C_STREAMS + 8 * 4;
const streamAt = (kind: number) => C_STREAMS + (kind - 1) * 4;

/** Frames (or a stream's DATA) one way and the other, from the client's side. */
export interface KwNodeCount {
	sent: number;
	sentBytes: number;
	recv: number;
	recvBytes: number;
}

/** What a connection carried (KwNode.traffic(), trafficOf()). */
export interface KwNodeTraffic {
	/** By frame type, named as in node/PROTOCOL.md (RUN, EVENT, BLK_WRITEZ, ...); bytes are whole frames. */
	frames: Record<string, KwNodeCount>;
	/** The streams' DATA by kind; bytes are the stream's. */
	streams: Partial<Record<StreamKind, KwNodeCount>>;
	/** RUNs answered, and the milliseconds from each RUN sent to its EVENT received, together. */
	runs: number;
	runMs: number;
	/** Swap bytes read and written, before packing (the BLK_* frames' bytes are what crossed). */
	swapRead: number;
	swapWrite: number;
}

/** Counters (KwNodeOptions.counters, possibly another thread's) as KwNodeTraffic. */
export function trafficOf(c: Float64Array): KwNodeTraffic {
	const count = (i: number): KwNodeCount => ({ sent: c[i]!, sentBytes: c[i + 1]!, recv: c[i + 2]!, recvBytes: c[i + 3]! });
	const frames: Record<string, KwNodeCount> = {};
	for (const [t, name] of NAMES) if (c[t * 4] || c[t * 4 + 2]) frames[name] = count(t * 4);
	const streams: Partial<Record<StreamKind, KwNodeCount>> = {};
	for (const [kind, k] of Object.entries(KIND) as [StreamKind, number][]) if (c[streamAt(k)] || c[streamAt(k) + 2]) streams[kind] = count(streamAt(k));
	return { frames, streams, runs: c[C_RUNS]!, runMs: c[C_RUN_MS]!, swapRead: c[C_SWAP_READ]!, swapWrite: c[C_SWAP_WRITE]! };
}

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
	/** Its Vulkan renderer's external presents, encoded (test/vk/relay.mjs --frames-port). */
	gpuFrames: boolean;
	/** Local TCP services on SERVICE streams, by name (the names are not in the offer: OPEN tells). */
	services: boolean;
	/** Native programs on EXEC streams (node/PROTOCOL.md, Remote execution). */
	exec: boolean;
	/** Its programs see the GPU (node/README.md, Native GPU apps). */
	execGpu: boolean;
	/** Volumes (KwNode.volumes(); node/README.md, Volumes). */
	volumes: boolean;
	/** macOS apps and simulators on DISPLAY streams (node/DISPLAY.md). */
	display: boolean;
	executor: "native" | "wasmtime" | "hvf";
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
	/** Where to count the traffic (KWNODE_COUNTERS, e.g. on a SharedArrayBuffer another thread reads with trafficOf()); default its own. */
	counters?: Float64Array;
}

/** A frame type's count one way and the other, as the node sees it ("in": to the node). */
export interface KwNodeStatsCount {
	in: number;
	in_bytes: number;
	out: number;
	out_bytes: number;
}

/** STATS_REPLY (KwNode.stats(); node/PROTOCOL.md). */
export interface KwNodeStats {
	uptime_ms: number;
	/** The machine now: CPUs, memory (bytes), and the CPUs' cumulative ticks (busy, in all) since boot; the use between two STATS is their change. */
	machine?: { cpus: number; mem_total: number; mem_available: number; cpu_busy?: number; cpu_total?: number };
	leases: {
		id: number;
		cores: number;
		ram: number;
		sessions: number;
		types: Record<string, KwNodeStatsCount>;
		cores_stats: {
			core: number;
			runs: number;
			exec_ns: number;
			pages_in: number;
			dirty_out: number;
			dirty_bytes: number;
			events: { syscall: number; fault: number; tick: number; interrupt: number; other: number };
		}[];
	}[];
	/** Frames by type since the node started, every lease's and connection's. */
	total: Record<string, KwNodeStatsCount>;
}

/** A volume of the node (VOLUME_LIST; node/PROTOCOL.md, Volumes). */
export interface KwNodeVolume {
	name: string;
	/** shared: files that every guest sees (mounted over NFS); block: a disk one guest at a time claims. */
	mode: "shared" | "block";
	/** Bytes: a block volume's, a shared one's file system's. */
	size: number;
	used: number;
	/** Where the node's configuration mounts it in a guest; empty: /mnt/NODE/NAME. */
	path: string;
	/** A shared volume's NFS path. */
	export: string;
	/** Who holds a block volume now (empty: free). */
	holder: string;
}

/** A block volume claimed (CLAIMED). */
export interface KwNodeClaim {
	handle: number;
	key: bigint;
	size: number;
	/** The image's identity, and its generation: a cache of it is valid while both are those it cached under. */
	image: bigint;
	generation: bigint;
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
 * renderer closes its side. close() ends both. A write resolves once its
 * DATA frames are sent and the connection's socket is not over
 * WS_HIGH_WATER.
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
	u64big(v: bigint): this {
		return this.u32(Number(v & 0xffffffffn)).u32(Number((v >> 32n) & 0xffffffffn));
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

/** @internal KWNODE_NET's syntax (node/PROTOCOL.md, Transport). */
export function parseNet(s: string | undefined): { halfRttMs: number; jitterMs: number; bitsPerMs: number } {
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

const PAGE = 4096;
const CODEC_STORED = 0;
const CODEC_DEFLATE = 1;

function packable(off: number, len: number): boolean {
	return len > 0 && off % PAGE === 0 && len % PAGE === 0;
}

async function pipeBytes(b: Uint8Array<ArrayBuffer>, t: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(t)).arrayBuffer());
}

/**
 * @internal BLK_WRITEZ's body (node/src/swap.zig), in parts: a bitmap of
 * the non-zero pages and a codec byte, then those pages, deflate-raw when
 * that is smaller. `data` is copied before the first await.
 */
export async function packPages(data: Uint8Array, deflate = true): Promise<Uint8Array[]> {
	const n = data.length / PAGE;
	const head = new Uint8Array(((n + 7) >> 3) + 1);
	const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.length >> 2) : null;
	const live: number[] = [];
	for (let i = 0; i < n; i++) {
		let nz = false;
		if (words) {
			for (let j = i * (PAGE >> 2), e = j + (PAGE >> 2); j < e && !nz; j++) nz = words[j] !== 0;
		} else {
			for (let j = i * PAGE, e = j + PAGE; j < e && !nz; j++) nz = data[j] !== 0;
		}
		if (nz) {
			head[i >> 3]! |= 1 << (i & 7);
			live.push(i);
		}
	}
	if (!live.length) return [head];
	if (!deflate) {
		head[head.length - 1] = CODEC_STORED;
		return [head, ...live.map((p) => data.subarray(p * PAGE, (p + 1) * PAGE))];
	}
	const raw = new Uint8Array(live.length * PAGE);
	live.forEach((p, k) => raw.set(data.subarray(p * PAGE, (p + 1) * PAGE), k * PAGE));
	const z = await pipeBytes(raw, new CompressionStream("deflate-raw"));
	const body = z.length < raw.length ? z : raw;
	head[head.length - 1] = body === z ? CODEC_DEFLATE : CODEC_STORED;
	return [head, body];
}

/** @internal BLK_DATAZ's body (packPages's format) as `len` bytes. */
export async function unpackPages(p: Uint8Array, len: number): Promise<Uint8Array> {
	const n = len / PAGE;
	const mapLen = (n + 7) >> 3;
	const codec = p[mapLen];
	let pages = p.subarray(mapLen + 1);
	if (codec === CODEC_DEFLATE) pages = await pipeBytes(pages.slice(), new DecompressionStream("deflate-raw"));
	else if (codec !== CODEC_STORED) throw new KwNodeError(`kwnode: swap data in an unknown codec (${codec})`, 5);
	const out = new Uint8Array(len);
	let at = 0;
	for (let i = 0; i < n; i++) {
		if (!((p[i >> 3]! >> (i & 7)) & 1)) continue;
		if (at + PAGE > pages.length) throw new KwNodeError("kwnode: swap data shorter than its pages", 5);
		out.set(pages.subarray(at, at + PAGE), i * PAGE);
		at += PAGE;
	}
	return out;
}

/** A connection to one kwnode. */
export class KwNode {
	readonly offer: KwNodeOffer;
	lease_: KwNodeLease | null = null;
	#ws: WebSocket;
	#waiters: { types: number[]; resolve: (f: Uint8Array) => void; reject: (e: Error) => void }[] = [];
	#streams = new Map<number, { push: (b: Uint8Array) => void; end: () => void; opened?: (err?: Error) => void; at: number }>();
	#nextChan = FIRST_STREAM;
	/** DIRTY frames of a core's RUN or SYNC in progress. */
	#dirty = new Map<number, (f: Uint8Array) => void>();
	#net: ReturnType<typeof parseNet>;
	#sendChain: Promise<void> = Promise.resolve();
	/** Bytes on #sendChain (the simulated network). */
	#delayed = 0;
	/** When the simulated network delivers the last frame sent (performance.now()). */
	#lastDue = 0;
	#drain: Promise<void> | null = null;
	#closed = false;
	#unhook?: () => void;
	/** onLost() callbacks. */
	#lost: ((e: Error) => void)[] = [];
	/** Traffic (KWNODE_COUNTERS). */
	#c: Float64Array;

	private constructor(ws: WebSocket, offer: KwNodeOffer, net: ReturnType<typeof parseNet>, counters: Float64Array) {
		this.#ws = ws;
		this.offer = offer;
		this.#net = net;
		this.#c = counters;
	}

	/** The connection ended (closed here, or lost). */
	get closed(): boolean {
		return this.#closed;
	}

	/** Calls `fn` once if the connection ends other than by close() (the node or the link went away). */
	onLost(fn: (e: Error) => void): void {
		if (!this.#closed) this.#lost.push(fn);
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
				let t: ReturnType<typeof setTimeout> | undefined;
				await new Promise<void>((r) => {
					wake = r;
					t = setTimeout(r, left);
				});
				// A timer left behind would keep a Node process alive until it fires.
				clearTimeout(t);
				wake = null;
			}
			return queue.shift()!;
		};
		const hello = new Writer(T.hello, 0).u16(KWNODE_VERSION).str(token).str(opts.client ?? "unkernel").bytes();
		let f: Uint8Array;
		try {
			await new Promise<void>((resolve, reject) => {
				ws.onopen = () => resolve();
				const t = setTimeout(() => reject(new KwNodeError(`cannot connect to ${u.href} within ${timeout} ms`, 0)), timeout);
				const fail = () => {
					clearTimeout(t);
					reject(new KwNodeError(`cannot connect to ${u.href}`, 0));
				};
				ws.addEventListener("open", () => clearTimeout(t));
				ws.addEventListener("error", fail);
				ws.addEventListener("close", fail);
			});
			ws.send(hello);
			f = await next();
			if (f[0] === T.error) throw errorOf(f);
			if (f[0] !== T.offer) throw new KwNodeError("unexpected answer to hello", 5);
		} catch (e) {
			// A node that does not answer in time, or refuses: no socket left behind.
			ws.close();
			throw e;
		}
		const net = parseNet(opts.net);
		const r = new Reader(f);
		r.u16();
		const cores = r.u16();
		const flags = r.u32();
		const ramBytes = r.u64();
		const offer: KwNodeOffer = {
			cores, ramBytes, name: r.str(), arch: r.str(),
			gpuVk: !!(flags & 1), gpuGl: !!(flags & 2), gpuSmi: !!(flags & 16), gpuFrames: !!(flags & 32),
			services: !!(flags & 128), exec: !!(flags & 256), execGpu: !!(flags & 512), volumes: !!(flags & 1024), display: !!(flags & 4096), executor: flags & 2048 ? "hvf" : flags & 8 ? "wasmtime" : "native",
		};
		const node = new KwNode(ws, offer, net, opts.counters ?? new Float64Array(KWNODE_COUNTERS));
		node.#c[T.hello * 4]!++;
		node.#c[T.hello * 4 + 1]! += hello.length;
		node.#c[T.offer * 4 + 2]!++;
		node.#c[T.offer * 4 + 3]! += f.length;
		node.#blkZip = !!(flags & 64);
		ws.onmessage = (e) => node.#receive(new Uint8Array(e.data as ArrayBuffer));
		ws.onclose = () => node.#down(new KwNodeError("the node closed the connection", 0));
		for (const q of queue) node.#receive(q);
		// A page's connection ends as the page goes, and its lease with it (a
		// reload leases again at once; a worker's sockets close only when the
		// browser kills the worker, 2 s later if it is busy).
		if ("onpagehide" in globalThis) {
			const target = globalThis as unknown as EventTarget;
			const hide = () => node.close();
			target.addEventListener("pagehide", hide);
			node.#unhook = () => target.removeEventListener("pagehide", hide);
		}
		return node;
	}

	/** Sends `frame` (copied by then: the caller may reuse its buffer). */
	#send(frame: Uint8Array<ArrayBuffer>): void {
		if (this.#closed) throw new KwNodeError("the connection is closed", 0);
		this.#c[frame[0]! * 4]!++;
		this.#c[frame[0]! * 4 + 1]! += frame.length;
		const n = this.#net;
		if (!n.halfRttMs && !n.jitterMs && !n.bitsPerMs) {
			// WebSocket.send() copies the bytes before it returns (Node's undici as browsers).
			this.#ws.send(frame);
			return;
		}
		frame = frame.slice();
		// As a link: delivered the latency after it was sent, frames in flight together, each its
		// transmission time after the one before, in order (node/src/transport.zig NetSim).
		const now = performance.now();
		const due = Math.max(now + n.halfRttMs + Math.random() * n.jitterMs, this.#lastDue) + (n.bitsPerMs ? (frame.length * 8) / n.bitsPerMs : 0);
		this.#lastDue = due;
		this.#delayed += frame.length;
		this.#sendChain = this.#sendChain.then(() => new Promise<void>((r) => setTimeout(() => {
			this.#delayed -= frame.length;
			if (!this.#closed) this.#ws.send(frame);
			r();
		}, due - performance.now())));
	}

	/** Bytes sent and not yet on the wire (the socket's, and the simulated network's). */
	get buffered(): number {
		return this.#ws.bufferedAmount + this.#delayed;
	}

	/** Resolves once `buffered` is at most half of WS_HIGH_WATER, or the connection closed; one poller for every waiter. */
	#drained(): Promise<void> {
		return this.#drain ??= new Promise<void>((resolve) => {
			const poll = () => {
				if (this.#closed || this.buffered <= WS_HIGH_WATER / 2) {
					this.#drain = null;
					resolve();
				} else setTimeout(poll, DRAIN_POLL_MS);
			};
			poll();
		});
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
		this.#c[t * 4 + 2]!++;
		this.#c[t * 4 + 3]! += f.length;
		if (chan >= FIRST_STREAM) {
			const s = this.#streams.get(chan);
			if (!s) return;
			if (t === T.opened) s.opened?.();
			else if (t === T.error) s.opened ? s.opened(errorOf(f)) : s.end();
			else if (t === T.data) {
				this.#c[s.at + 2]!++;
				this.#c[s.at + 3]! += f.length - 4;
				s.push(f.subarray(4));
			}
			else if (t === T.close) s.end();
			return;
		}
		if (t === T.dirty) {
			this.#dirty.get(chan)?.(f);
			return;
		}
		if (t === T.blkData || t === T.blkDataz || t === T.blkDone || t === T.vdata || t === T.vdone) {
			const id = new DataView(f.buffer, f.byteOffset + 4, 4).getUint32(0, true);
			const w = this.#blkWait.get(id);
			this.#blkWait.delete(id);
			w?.resolve(f);
			return;
		}
		const i = this.#waiters.findIndex((w) => w.types.includes(t) || t === T.error);
		if (i < 0) {
			// An ERROR for no other request: the oldest swap request's.
			const [id, w] = t === T.error ? this.#blkWait.entries().next().value ?? [] : [];
			if (w) {
				this.#blkWait.delete(id!);
				w.reject(errorOf(f));
			}
			return;
		}
		const [w] = this.#waiters.splice(i, 1);
		if (t === T.error) w!.reject(errorOf(f));
		else w!.resolve(f);
	}

	#down(e: Error, lost = true): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#unhook?.();
		const lostFns = lost ? this.#lost : [];
		this.#lost = [];
		for (const fn of lostFns) queueMicrotask(() => fn(e));
		for (const w of this.#waiters) w.reject(e);
		this.#waiters = [];
		for (const w of this.#blkWait.values()) w.reject(e);
		this.#blkWait.clear();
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

	/** @internal A RUN frame (built by kwnode/cpu.ts) and its EVENT; `dirty` gets the DIRTY frames before it. */
	run(frame: Uint8Array<ArrayBuffer>, dirty: (f: Uint8Array) => void): Promise<Uint8Array> {
		const chan = frame[2]! | (frame[3]! << 8);
		this.#dirty.set(chan, dirty);
		const t0 = performance.now();
		return this.#request(frame, EVENT).finally(() => {
			this.#dirty.delete(chan);
			this.#c[C_RUNS]!++;
			this.#c[C_RUN_MS]! += performance.now() - t0;
		});
	}

	/** @internal SYNC core `chan`: its SYNCED (`u32 n, pages` after the header); the DIRTY frames go to `dirty`. */
	sync(chan: number, dirty?: (f: Uint8Array) => void): Promise<Uint8Array> {
		if (dirty) this.#dirty.set(chan, dirty);
		return this.#request(new Writer(T.sync, chan).bytes(), [T.synced]).finally(() => this.#dirty.delete(chan));
	}

	#blkId = 0;
	/** The node takes BLK_READZ and BLK_WRITEZ (OFFER bit 6). */
	#blkZip = false;
	/** BLK_* requests sent and not answered, by id. */
	#blkWait = new Map<number, { resolve: (f: Uint8Array) => void; reject: (e: Error) => void }>();

	/**
	 * Sends a BLK_* request now and resolves with its answer's data. Requests
	 * in flight are not ordered, as the kernel's block layer does not order
	 * them: a read does not wait behind an earlier write's packing.
	 */
	#blk(t: number, off: number, len: number, body: readonly Uint8Array[] = []): Promise<Uint8Array> {
		const id = this.#blkId = (this.#blkId + 1) >>> 0;
		const head = new Writer(t, 0).u32(id).u64(off).u32(len).bytes();
		let frame = head;
		if (body.length) {
			frame = new Uint8Array(body.reduce((n, b) => n + b.length, head.length));
			frame.set(head);
			let o = head.length;
			for (const b of body) {
				frame.set(b, o);
				o += b.length;
			}
		}
		return new Promise<Uint8Array>((resolve, reject) => {
			this.#blkWait.set(id, { resolve, reject });
			try {
				this.#send(frame);
			} catch (e) {
				this.#blkWait.delete(id);
				reject(e as Error);
			}
		}).then((f) => {
			const status = new DataView(f.buffer, f.byteOffset + 8, 4).getInt32(0, true);
			if (status) throw new KwNodeError(`kwnode: swap I/O failed (${status})`, 0);
			return f.subarray(12);
		});
	}

	/** @internal The lease's swap store (kwnode/swap.ts NodeSwapDisk). */
	blkRead(off: number, len: number): Promise<Uint8Array> {
		this.#c[C_SWAP_READ]! += len;
		if (this.#blkZip && packable(off, len)) return this.#blk(T.blkReadz, off, len).then((p) => unpackPages(p, len));
		return this.#blk(T.blkRead, off, len);
	}

	/** @internal `views`' bytes are copied before it returns. */
	blkWrite(off: number, views: readonly Uint8Array[]): Promise<unknown> {
		const len = views.reduce((n, v) => n + v.length, 0);
		this.#c[C_SWAP_WRITE]! += len;
		if (!this.#blkZip || !packable(off, len)) return this.#blk(T.blkWrite, off, len, views);
		const data = views.length === 1 ? views[0]! : new Uint8Array(len);
		if (views.length > 1) {
			let o = 0;
			for (const v of views) {
				data.set(v, o);
				o += v.length;
			}
		}
		return packPages(data).then((body) => this.#blk(T.blkWritez, off, len, body));
	}

	/** @internal */
	blkDiscard(off: number, len: number): Promise<unknown> {
		return this.#blk(T.blkDiscard, off, len);
	}

	/** The node's volumes (OFFER bit 10). */
	async volumes(): Promise<KwNodeVolume[]> {
		const r = new Reader(await this.#request(new Writer(T.volumes, 0).bytes(), [T.volumeList]));
		const out: KwNodeVolume[] = [];
		for (let n = r.u16(); n > 0; n--) {
			out.push({ name: r.str(), mode: r.u8() ? "block" : "shared", size: r.u64(), used: r.u64(), path: r.str(), export: r.str(), holder: r.str() });
		}
		return out;
	}

	/** Claims block volume `name` (`key` 0n: a new claim; a claim's key resumes it). Rejects with code 3 while another holds it. */
	async claim(name: string, client: bigint, key: bigint, holder: string): Promise<KwNodeClaim> {
		const f = await this.#request(new Writer(T.claim, 0).str(name).u64big(client).u64big(key).str(holder).bytes(), [T.claimed]);
		const r = new Reader(f);
		return { handle: r.u16(), key: r.u64big(), size: r.u64(), image: r.u64big(), generation: r.u64big() };
	}

	/** Gives claim `handle` up at once. */
	release(handle: number): void {
		if (!this.#closed) this.#send(new Writer(T.release, 0).u16(handle).bytes());
	}

	/** Sends a volume request (`head` after its id) with `body`; resolves with its answer after the status, or rejects with the errno. */
	#vio(t: number, head: (w: Writer) => Writer, body: readonly Uint8Array[] = []): Promise<Uint8Array> {
		const id = this.#blkId = (this.#blkId + 1) >>> 0;
		const h = head(new Writer(t, 0).u32(id)).bytes();
		let frame = h;
		if (body.length) {
			frame = new Uint8Array(body.reduce((n, b) => n + b.length, h.length));
			frame.set(h);
			let o = h.length;
			for (const b of body) {
				frame.set(b, o);
				o += b.length;
			}
		}
		return new Promise<Uint8Array>((resolve, reject) => {
			this.#blkWait.set(id, { resolve, reject });
			try {
				this.#send(frame);
			} catch (e) {
				this.#blkWait.delete(id);
				reject(e as Error);
			}
		}).then((f) => {
			const status = new DataView(f.buffer, f.byteOffset + 8, 4).getInt32(0, true);
			if (status) throw new KwNodeError(`kwnode: volume I/O failed (errno ${-status})`, -status);
			return f.subarray(12);
		});
	}

	/** @internal Reads `len` bytes at `off` of claim `handle` (4 KiB multiples); `deflate`: the node may compress them. */
	vread(handle: number, off: number, len: number, deflate: boolean): Promise<Uint8Array> {
		return this.#vio(T.vread, (w) => w.u16(handle).u64(off).u32(len).u8(deflate ? 1 : 0)).then((p) => unpackPages(p, len));
	}

	/** @internal Writes `packed` (packPages() of `len` bytes) at `off`. */
	vwrite(handle: number, off: number, len: number, packed: readonly Uint8Array[]): Promise<unknown> {
		return this.#vio(T.vwrite, (w) => w.u16(handle).u64(off).u32(len), packed);
	}

	/** @internal Resolves once the volume's image is on the node's stable storage. */
	vflush(handle: number): Promise<unknown> {
		return this.#vio(T.vflush, (w) => w.u16(handle));
	}

	/** @internal */
	vdiscard(handle: number, off: number, len: number): Promise<unknown> {
		return this.#vio(T.vdiscard, (w) => w.u16(handle).u64(off).u64(len));
	}

	/** @internal Stops core `chan`'s RUN: it ends with KW_EV_INTERRUPT. */
	interrupt(chan: number): void {
		if (!this.#closed) this.#send(new Writer(T.interrupt, chan).bytes());
	}

	/**
	 * A byte stream to the node's Vulkan (vk/PROTOCOL.md) or vtest (gl/bridge)
	 * renderer, its nvidia-smi relay, a program it runs (exec), or the local
	 * TCP service `name` of its `services` (service; ERROR 7 if it has none
	 * of that name).
	 */
	async openStream(kind: Exclude<StreamKind, "service" | "exec" | "watch">): Promise<KwNodeStream>;
	/** service: TCP service `name`; watch: shared volume `name`'s changes (node/PROTOCOL.md, Volumes). */
	async openStream(kind: "service" | "watch", name: string): Promise<KwNodeStream>;
	/** exec: `request` (the program's request, node/PROTOCOL.md) goes right behind the OPEN, not a round trip later. */
	async openStream(kind: "exec", request?: Uint8Array): Promise<KwNodeStream>;
	async openStream(kind: StreamKind, arg?: string | Uint8Array): Promise<KwNodeStream> {
		if (this.#closed) throw new KwNodeError("the connection is closed", 0);
		const chan = this.#channel();
		const at = streamAt(KIND[kind]);
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		// The node closed its side (CLOSE or ERROR): it holds the channel no more, and drops DATA.
		let ended = false;
		// This side closed: the readable is done; the channel stays taken until the node's CLOSE.
		let local = false;
		let sentClose = false;
		const finish = () => {
			try {
				ctl.close();
			} catch {}
		};
		const end = () => {
			if (ended) return;
			ended = true;
			this.#streams.delete(chan);
			finish();
		};
		const halfClose = () => {
			if (sentClose || ended || this.#closed) return;
			sentClose = true;
			this.#send(new Writer(T.close, chan).bytes());
		};
		const close = () => {
			halfClose();
			local = true;
			finish();
		};
		// A reader that cancels closes the stream (an enqueue after it would throw in #receive).
		const readable = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c), cancel: close });
		const opened = new Promise<void>((resolve, reject) => {
			this.#streams.set(chan, {
				push: (b) => !local && !ended && ctl.enqueue(b),
				end,
				at,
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
		const sendData = (chunk: Uint8Array) => {
			this.#c[at]! += Math.ceil(chunk.length / MAX_DATA);
			this.#c[at + 1]! += chunk.length;
			for (let o = 0; o < chunk.length; o += MAX_DATA) {
				const part = chunk.subarray(o, o + MAX_DATA);
				const frame = new Uint8Array(4 + part.length);
				frame[0] = T.data;
				frame[2] = chan & 0xff;
				frame[3] = chan >> 8;
				frame.set(part, 4);
				this.#send(frame);
			}
		};
		const open = new Writer(T.open, chan).u8(KIND[kind]);
		if (kind === "service" || kind === "watch") open.str(arg as string);
		this.#send(open.bytes());
		// The node takes an EXEC's DATA at once (its program exists before OPENED; a refused OPEN drops it).
		if (kind === "exec" && arg instanceof Uint8Array) sendData(arg);
		await opened;
		const writable = new WritableStream<Uint8Array>({
			write: async (chunk) => {
				// The node closed the stream: it would drop the DATA.
				if (ended) return;
				sendData(chunk);
				if (this.buffered > WS_HIGH_WATER) await this.#drained();
			},
			close: halfClose,
			abort: close,
		});
		return { readable, writable, close };
	}

	/** A stream channel no stream holds (the node may still hold one this side closed: it is free at the node's CLOSE). */
	#channel(): number {
		for (let i = FIRST_STREAM; i <= 0xffff; i++) {
			const chan = this.#nextChan++;
			if (this.#nextChan > 0xffff) this.#nextChan = FIRST_STREAM;
			if (!this.#streams.has(chan)) return chan;
		}
		throw new KwNodeError("kwnode: every stream channel is taken", 0);
	}

	/** What this connection carried so far. */
	traffic(): KwNodeTraffic {
		return trafficOf(this.#c);
	}

	/**
	 * The node's counters (STATS, node/PROTOCOL.md): its uptime, and per lease
	 * (every connection of it) its frames each way by type and per core its
	 * runs, execution time, pages and events; also the node's totals.
	 */
	async stats(): Promise<KwNodeStats> {
		const f = await this.#request(new Writer(T.stats, 0).bytes(), [T.statsReply]);
		const n = new DataView(f.buffer, f.byteOffset + 4, 4).getUint32(0, true);
		return JSON.parse(new TextDecoder().decode(f.subarray(8, 8 + n))) as KwNodeStats;
	}

	/** Ends the connection (and with it the lease). */
	close(): void {
		this.#down(new KwNodeError("closed", 0), false);
		this.#ws.close();
	}
}

function errorOf(f: Uint8Array): KwNodeError {
	const r = new Reader(f);
	const code = r.u16();
	return new KwNodeError(`kwnode: ${r.str()}`, code);
}

