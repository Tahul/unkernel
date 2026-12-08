// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A node's block volume as the guest's disk (node/README.md, Volumes;
// node/PROTOCOL.md, Volumes): claimed on a connection of its own, its
// requests many at once (the kernel's queue is their limit), each packed
// (zero pages cost a bit) and deflated while the link is slower than
// deflate. A lost connection is taken up again with the claim's key for
// up to 60 s; requests wait meanwhile and are sent again (they are
// idempotent). With a cache (VolumeCache), blocks read or written before
// come from local storage, across boots too: the cache is write-through
// and valid while the node's image and generation are those it was made
// under.

import { F_DISCARD, F_FLUSH, FlushTracker, type BlockDevice, type MaybePromise } from "../block.ts";
import { KwNode, KwNodeError, packPages, type KwNodeClaim } from "../kwnode.ts";
import { readKwsparse } from "../kwsparse.ts";

const BLOCK = 4096;
/** How long a lost node is waited for before the volume's I/O fails. */
export const VOLUME_GRACE_MS = 60_000;
/** Below this throughput (bytes per ms) reads and writes are deflated (the node's deflate does about 90 MB/s a thread). */
const DEFLATE_BELOW = 60_000;

/** Local storage for a VolumeCache: synchronous or not (a file, an OPFS sync handle). */
export interface VolumeCacheStore {
	read(off: number, out: Uint8Array): MaybePromise<void>;
	write(off: number, data: Uint8Array): MaybePromise<void>;
	/** The cache's state as last saved, if any. */
	loadState(): MaybePromise<Uint8Array | undefined>;
	saveState(state: Uint8Array): MaybePromise<void>;
	/** An intent record (appended; the state's save empties it). */
	appendIntent(rec: Uint8Array): MaybePromise<void>;
	loadIntents(): MaybePromise<Uint8Array | undefined>;
	/** The client id this storage keeps (made once). */
	readonly client: bigint;
}

/**
 * Which blocks of a volume the store holds. Its state (saved at flushes and
 * every few seconds of writes): `image, generation` (u64 each), a bitmap of
 * the blocks held. Before a write goes to the node its blocks are noted in
 * the intent log, so that a cache that outlived a crash between the node's
 * write and its own never serves the old data.
 */
export class VolumeCache {
	readonly store: VolumeCacheStore;
	readonly blocks: number;
	readonly capBlocks: number;
	#map: Uint8Array;
	/** Blocks in the order they came (the oldest leave first beyond the cap). */
	#order: number[] = [];
	#held = 0;
	#image = 0n;
	#generation = 0n;
	#saveTimer: ReturnType<typeof setTimeout> | undefined;
	hits = 0;
	misses = 0;

	constructor(store: VolumeCacheStore, size: number, capBytes: number) {
		this.store = store;
		this.blocks = Math.ceil(size / BLOCK);
		this.capBlocks = Math.max(1, Math.floor(capBytes / BLOCK));
		this.#map = new Uint8Array(Math.ceil(this.blocks / 8));
	}

	/** Loads the saved state; drops it unless it is `image`'s at `generation`. */
	async open(image: bigint, generation: bigint): Promise<void> {
		this.#image = image;
		this.#generation = generation;
		const st = await this.store.loadState();
		const intents = await this.store.loadIntents();
		if (st && st.length === 16 + this.#map.length) {
			const dv = new DataView(st.buffer, st.byteOffset, 16);
			if (dv.getBigUint64(0, true) === image && dv.getBigUint64(8, true) === generation) this.#map.set(st.subarray(16));
		}
		if (intents) for (let o = 0; o + 8 <= intents.length; o += 8) {
			const dv = new DataView(intents.buffer, intents.byteOffset + o, 8);
			this.#clear(dv.getUint32(0, true), dv.getUint32(4, true), false);
		}
		for (let b = 0; b < this.blocks; b++) if (this.has(b)) {
			this.#order.push(b);
			this.#held++;
		}
		await this.save();
	}

	has(b: number): boolean {
		return ((this.#map[b >> 3]! >> (b & 7)) & 1) === 1;
	}

	get heldBytes(): number {
		return this.#held * BLOCK;
	}

	#clear(first: number, n: number, count = true): boolean {
		let any = false;
		for (let b = first; b < first + n && b < this.blocks; b++) if (this.has(b)) {
			this.#map[b >> 3]! &= ~(1 << (b & 7));
			if (count) this.#held--;
			any = true;
		}
		return any;
	}

	/** Before a write or discard of [first, first + n) goes to the node. */
	async invalidate(first: number, n: number): Promise<void> {
		if (!this.#clear(first, n)) return;
		const rec = new Uint8Array(8);
		const dv = new DataView(rec.buffer);
		dv.setUint32(0, first, true);
		dv.setUint32(4, n, true);
		await this.store.appendIntent(rec);
	}

	/** `data` (whole blocks from block `first`) as the node has them now. */
	async fill(first: number, data: Uint8Array): Promise<void> {
		await this.store.write(first * BLOCK, data);
		for (let i = 0; i < data.length / BLOCK; i++) {
			const b = first + i;
			if (this.has(b)) continue;
			this.#map[b >> 3]! |= 1 << (b & 7);
			this.#order.push(b);
			this.#held++;
		}
		while (this.#held > this.capBlocks && this.#order.length) {
			const b = this.#order.shift()!;
			if (this.has(b)) this.#clear(b, 1);
		}
		this.#scheduleSave();
	}

	read(first: number, out: Uint8Array): MaybePromise<void> {
		return this.store.read(first * BLOCK, out);
	}

	#scheduleSave(): void {
		if (this.#saveTimer) return;
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = undefined;
			void this.save();
		}, 5000);
		(this.#saveTimer as { unref?: () => void }).unref?.();
	}

	/** Saves the state (and empties the intent log). */
	async save(): Promise<void> {
		const st = new Uint8Array(16 + this.#map.length);
		const dv = new DataView(st.buffer, 0, 16);
		dv.setBigUint64(0, this.#image, true);
		dv.setBigUint64(8, this.#generation, true);
		st.set(this.#map, 16);
		await this.store.saveState(st);
	}

	close(): Promise<void> {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = undefined;
		return this.save();
	}
}

export interface VolumeDiskOptions {
	/** Shown to another guest that finds the volume held. */
	holder: string;
	/** The claimant's id (a cache's, which then stays valid across boots); default: random. */
	client?: bigint;
	cache?: { store: VolumeCacheStore; capBytes: number };
	log?: (msg: string) => void;
}

/** A node's block volume (BlockDevice): see the top of this file. */
export class NodeVolumeDisk implements BlockDevice {
	readonly size: number;
	readonly flags = F_FLUSH | F_DISCARD;
	readonly blockSize = BLOCK;
	readonly persistent = true;
	readonly name: string;
	readonly nodeName: string;
	readonly cache?: VolumeCache;
	#url: string;
	#opts: VolumeDiskOptions;
	#client: bigint;
	#node: KwNode;
	#claim: KwNodeClaim;
	#reconnecting: Promise<void> | null = null;
	/** When the connection was lost (0: it is not). */
	#lostAt = 0;
	#closed = false;
	#flushes = new FlushTracker();
	/** Throughput of large transfers, bytes per ms (an average). */
	#rate = Infinity;
	readonly stats = { reads: 0, writes: 0, bytesRead: 0, bytesWritten: 0, deflated: 0, reconnects: 0 };

	private constructor(url: string, name: string, node: KwNode, claim: KwNodeClaim, client: bigint, opts: VolumeDiskOptions, cache?: VolumeCache) {
		this.#url = url;
		this.name = name;
		this.nodeName = node.offer.name;
		this.#node = node;
		this.#claim = claim;
		this.#client = client;
		this.#opts = opts;
		this.size = claim.size;
		this.cache = cache;
	}

	/** Claims block volume `name` of the node at `url` on a connection of its own. Rejects (code 3) while another guest holds it. */
	static async open(url: string, name: string, opts: VolumeDiskOptions): Promise<NodeVolumeDisk> {
		const client = opts.cache?.store.client ?? opts.client ?? randomId();
		const node = await KwNode.connect(url, { client: `unkernel volume ${name}` });
		let claim: KwNodeClaim;
		try {
			claim = await node.claim(name, client, 0n, opts.holder);
		} catch (e) {
			node.close();
			throw e;
		}
		let cache: VolumeCache | undefined;
		if (opts.cache) {
			cache = new VolumeCache(opts.cache.store, claim.size, opts.cache.capBytes);
			await cache.open(claim.image, claim.generation).catch((e: Error) => {
				opts.log?.(`[host] volume ${name}: no cache: ${e.message}`);
				cache = undefined;
			});
		}
		return new NodeVolumeDisk(url, name, node, claim, client, opts, cache);
	}

	get flushSeq(): number {
		return this.#flushes.flushSeq;
	}

	whenFlushed(after: number): Promise<void> {
		return this.#flushes.whenFlushed(after);
	}

	get #deflate(): boolean {
		return this.#rate < DEFLATE_BELOW;
	}

	#measure(bytes: number, ms: number): void {
		if (bytes < 64 << 10 || ms <= 0) return;
		const r = bytes / ms;
		this.#rate = this.#rate === Infinity ? r : this.#rate * 0.8 + r * 0.2;
	}

	/** Runs `op` on the live connection; a lost one is taken up again (with the claim) for VOLUME_GRACE_MS, then the error stands. */
	async #io<T>(op: (node: KwNode, handle: number) => Promise<T>): Promise<T> {
		for (;;) {
			if (this.#closed) throw new KwNodeError(`volume ${this.name}: closed`, 0);
			const node = this.#node;
			try {
				return await op(node, this.#claim.handle);
			} catch (e) {
				if (!(e instanceof KwNodeError) || e.code !== 0 || !node.closed) throw e;
				await this.#reconnect();
			}
		}
	}

	#reconnect(): Promise<void> {
		this.#lostAt ||= Date.now();
		this.#reconnecting ??= (async () => {
			const log = this.#opts.log;
			log?.(`[host] volume ${this.name}: kwnode ${this.nodeName} lost; its I/O waits up to ${VOLUME_GRACE_MS / 1000} s`);
			for (let wait = 250; ; wait = Math.min(wait * 2, 4000)) {
				if (this.#closed) throw new KwNodeError(`volume ${this.name}: closed`, 0);
				if (Date.now() - this.#lostAt > VOLUME_GRACE_MS) throw new KwNodeError(`volume ${this.name}: kwnode ${this.nodeName} unreachable for ${VOLUME_GRACE_MS / 1000} s`, 0);
				try {
					const n = await KwNode.connect(this.#url, { client: `unkernel volume ${this.name}`, timeout: 5000 });
					try {
						this.#claim = await n.claim(this.name, this.#client, this.#claim.key, this.#opts.holder);
					} catch (e) {
						n.close();
						// Another guest holds it: no point in trying again.
						if (e instanceof KwNodeError && e.code === 3) {
							this.#lostAt = 1;
							throw e;
						}
						throw e;
					}
					this.#node = n;
					this.#lostAt = 0;
					this.stats.reconnects++;
					log?.(`[host] volume ${this.name}: kwnode ${this.nodeName} back`);
					return;
				} catch (e) {
					if (e instanceof KwNodeError && e.code === 3) throw e;
					await new Promise((r) => setTimeout(r, wait));
				}
			}
		})().finally(() => (this.#reconnecting = null));
		return this.#reconnecting;
	}

	async read(off: number, views: Uint8Array[]): Promise<void> {
		const len = views.reduce((n, v) => n + v.length, 0);
		const out = views.length === 1 ? views[0]! : new Uint8Array(len);
		const first = off / BLOCK, n = len / BLOCK;
		const c = this.cache;
		// Runs of held blocks from the cache, runs of the others from the node, all at once.
		const parts: Promise<void>[] = [];
		for (let i = 0; i < n;) {
			const hit = !!c?.has(first + i);
			let e = i + 1;
			while (e < n && !!c?.has(first + e) === hit) e++;
			const dst = out.subarray(i * BLOCK, e * BLOCK);
			const at = first + i;
			if (hit) {
				c!.hits += e - i;
				parts.push(Promise.resolve(c!.read(at, dst)));
			} else {
				if (c) c.misses += e - i;
				parts.push(this.#fetch(at, dst));
			}
			i = e;
		}
		await Promise.all(parts);
		if (out !== views[0]) {
			let o = 0;
			for (const v of views) {
				v.set(out.subarray(o, o + v.length));
				o += v.length;
			}
		}
		this.stats.reads++;
		this.stats.bytesRead += len;
	}

	async #fetch(first: number, dst: Uint8Array): Promise<void> {
		const t0 = performance.now();
		const deflate = this.#deflate;
		const data = await this.#io((node, h) => node.vread(h, first * BLOCK, dst.length, deflate));
		this.#measure(dst.length, performance.now() - t0);
		if (deflate) this.stats.deflated += dst.length;
		dst.set(data);
		if (this.cache) await this.cache.fill(first, data).catch(() => {});
	}

	async write(off: number, views: Uint8Array[]): Promise<void> {
		const len = views.reduce((n, v) => n + v.length, 0);
		// A copy: the views are the kernel's, theirs again once this settles; the cache takes it after.
		const data = new Uint8Array(len);
		let o = 0;
		for (const v of views) {
			data.set(v, o);
			o += v.length;
		}
		const first = off / BLOCK;
		await this.cache?.invalidate(first, len / BLOCK);
		const deflate = this.#deflate;
		const packed = await packPages(data, deflate);
		const t0 = performance.now();
		await this.#io((node, h) => node.vwrite(h, off, len, packed));
		this.#measure(len, performance.now() - t0);
		if (deflate) this.stats.deflated += len;
		if (this.cache) await this.cache.fill(first, data).catch(() => {});
		this.stats.writes++;
		this.stats.bytesWritten += len;
	}

	async flush(): Promise<void> {
		const seq = this.#flushes.begin();
		await this.#io((node, h) => node.vflush(h));
		await this.cache?.save().catch(() => {});
		this.#flushes.done(seq);
	}

	async discard(off: number, len: number): Promise<void> {
		await this.cache?.invalidate(Math.ceil(off / BLOCK), Math.floor((off + len) / BLOCK) - Math.ceil(off / BLOCK));
		await this.#io((node, h) => node.vdiscard(h, off, len));
	}

	/** The node's VOLUME_LIST entry of this volume now. */
	async info(): Promise<{ used: number; size: number } | undefined> {
		return this.#io(async (node) => (await node.volumes()).find((v) => v.name === this.name));
	}

	/** Gives the claim up and closes the connection. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.cache?.close().catch(() => {});
		this.#node.release(this.#claim.handle);
		this.#node.close();
	}
}

function randomId(): bigint {
	const b = new BigUint64Array(1);
	crypto.getRandomValues(b);
	return b[0]! || 1n;
}

/** A block volume to attach (KernelHandle.attachVolume()). */
export interface VolumeAttachSpec {
	/** The node's URL (with its token). */
	url: string;
	/** The volume's name on the node. */
	name: string;
	/** Shown to another guest that finds it held. */
	holder: string;
	/** Local cache cap in bytes (0 or missing: no cache). */
	cacheBytes?: number;
}

/** Claims and opens `spec`'s volume, with a cache from `cacheStore` (NODE-NAME as its key) when asked and possible. */
export async function openVolume(spec: VolumeAttachSpec, cacheStore: ((key: string) => Promise<VolumeCacheStore>) | undefined, log: (msg: string) => void): Promise<NodeVolumeDisk> {
	let cache: VolumeDiskOptions["cache"];
	if (spec.cacheBytes && cacheStore) {
		const key = `${new URL(spec.url).host}-${spec.name}`;
		cache = await cacheStore(key).then((store) => ({ store, capBytes: spec.cacheBytes! }), (e: Error) => {
			log(`[host] volume ${spec.name}: no local cache: ${e.message}`);
			return undefined;
		});
	}
	return NodeVolumeDisk.open(spec.url, spec.name, { holder: spec.holder, cache, log });
}

/** An ext4 file system's volume label at the start of `disk` ("" if it is not ext4). */
async function ext4Label(disk: NodeVolumeDisk): Promise<string> {
	const sb = new Uint8Array(BLOCK);
	await disk.read(0, [sb]);
	if (sb[1024 + 56] !== 0x53 || sb[1024 + 57] !== 0xef) return "";
	const raw = sb.subarray(1024 + 120, 1024 + 136);
	const end = raw.indexOf(0);
	return new TextDecoder().decode(end < 0 ? raw : raw.subarray(0, end));
}

/**
 * Makes block volume `disk` the guest's data disk, which the guest's init
 * mounts at /data and grows to the volume. Returns its ext4 label, for
 * kw.data=LABEL. A volume that is a data disk already (labelled kwdata, or
 * its own name: one used so before) is kept. With `image` (a kwsparse
 * image, gzipped or not, or a raw one: an earlier data disk to move here) a
 * volume as kwnode made it (its own name as label, almost nothing in use)
 * is emptied and written with it; without, it is used as it is, an empty
 * ext4. A blank volume (no ext4, its first 64 KiB zeros: a macOS node
 * without mke2fs makes them so) is written with `image`, else `template`
 * (the kernel bundle's data disk, kwdata). Anything else is refused, never
 * overwritten.
 */
export async function prepareDataVolume(disk: NodeVolumeDisk, image: Uint8Array | undefined, log: (msg: string) => void, template?: Uint8Array): Promise<string> {
	const label = await ext4Label(disk);
	const own = disk.name.slice(0, 16);
	if (label === "kwdata" || (label === own && !image)) return label;
	if (!label && await isBlank(disk)) {
		image ??= template;
		if (!image) throw new Error(`volume ${disk.name} is blank, and there is no data disk template to write`);
		return writeDataImage(disk, image, log);
	}
	const used = (await disk.info())?.used ?? Infinity;
	if (label !== own || used > 256 * 2 ** 20)
		throw new Error(`volume ${disk.name} holds ${label ? `an ext4 file system labelled ${JSON.stringify(label)}` : "something other than ext4"} with ${Math.round(used / 2 ** 20)} MiB in use, not a data disk: not overwritten`);
	if (!image) throw new Error(`volume ${disk.name}: nothing to write`);
	return writeDataImage(disk, image, log);
}

/** The first 64 KiB are zeros. */
async function isBlank(disk: NodeVolumeDisk): Promise<boolean> {
	const b = new Uint8Array(16 * BLOCK);
	await disk.read(0, [b]);
	return b.every((x) => x === 0);
}

/** Empties `disk` and writes `image` (a kwsparse image, gzipped or not, or a raw disk image: its non-zero blocks); returns its label. */
async function writeDataImage(disk: NodeVolumeDisk, image: Uint8Array, log: (msg: string) => void): Promise<string> {
	const sparse = (image[0] === 0x1f && image[1] === 0x8b) || new TextDecoder().decode(image.subarray(0, 8)) === "KWSPARS1";
	const img: ImageBlocks = sparse ? await readKwsparse(image).then((k) => ({ ...k, span: (i: number, e: number) => k.data.subarray(i * BLOCK, e * BLOCK) })) : rawBlocks(image);
	if (img.blockSize !== BLOCK || img.size > disk.size) throw new Error(`the data disk image (${img.size} bytes, ${img.blockSize}-byte blocks) does not fit volume ${disk.name} (${disk.size} bytes)`);
	log(`[host] volume ${disk.name}: made the data disk (${Math.round(img.indices.length * BLOCK / 2 ** 20)} MiB written)`);
	await disk.discard(0, disk.size);
	// Runs of consecutive blocks, 512 KiB a write, 32 at once.
	const runs: { at: number; data: Uint8Array }[] = [];
	for (let i = 0; i < img.indices.length;) {
		let e = i + 1;
		while (e < img.indices.length && e - i < 128 && img.indices[e] === img.indices[e - 1]! + 1) e++;
		runs.push({ at: img.indices[i]! * BLOCK, data: img.span(i, e) });
		i = e;
	}
	for (let k = 0; k < runs.length; k += 32) await Promise.all(runs.slice(k, k + 32).map((r) => disk.write(r.at, [r.data])));
	await disk.flush();
	return await ext4Label(disk) || "kwdata";
}

/** An image's non-zero blocks: indices[i] is the disk block of entry i; span(i, e) the data of entries i to e (consecutive blocks). */
interface ImageBlocks {
	size: number;
	blockSize: number;
	indices: number[];
	span(i: number, e: number): Uint8Array;
}

/** A raw disk image's non-zero blocks. */
function rawBlocks(image: Uint8Array): ImageBlocks {
	const indices: number[] = [];
	for (let b = 0; b * BLOCK < image.length; b++) {
		const blk = image.subarray(b * BLOCK, (b + 1) * BLOCK);
		if (blk.some((x) => x !== 0)) indices.push(b);
	}
	return { size: Math.ceil(image.length / BLOCK) * BLOCK, blockSize: BLOCK, indices, span: (i, e) => image.subarray(indices[i]! * BLOCK, (indices[e - 1]! + 1) * BLOCK) };
}
