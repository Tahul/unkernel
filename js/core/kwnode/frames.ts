// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Guest Vulkan's frames from a node's renderer (node/README.md, Remote
// GPU): encoded there (test/vk/relay.mjs --frames-port), decoded here with
// WebCodecs for a page compositor. Browsers only (VideoDecoder); on the
// thread that holds the node. Every ImageBitmap and VideoFrame is closed:
// a frame given out by externalImage() is the caller's to close, the
// others are closed when replaced, dropped or at close().

import type { KwNode, KwNodeStream } from "../kwnode.ts";
import type { VkExternalRef } from "../vk-host.ts";
import { ByteQueue } from "./bytes.ts";

/**
 * A remote renderer's external presents, as a page compositor sees them
 * (vk.ts externalImage(), wland's resolveExternal): each guest Vulkan
 * connection's frames, encoded on the node (test/vk/relay.mjs
 * --frames-port), decoded here (WebCodecs). A connection is subscribed to
 * at its first resolve; a resolve takes the newest decoded frame (the
 * caller closes it), null while none came since the last (the surface keeps
 * its content). One stream per connection: its swapchain images share it.
 */
export class RemoteFrames {
	#log: (msg: string) => void;
	#stream: KwNodeStream | null = null;
	#writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
	#subs = new Set<number>();
	#latest = new Map<number, ImageBitmap>();
	/** Per connection: its decoder, the newest frame given to #latest (decode order), when a frame last came, when a key frame was last asked for. */
	#dec = new Map<number, { dec: VideoDecoder; codec: string; w: number; h: number; shown: number; at: number }>();
	#asked = new Map<number, number>();
	#closed = false;
	readonly stats = { frames: 0, bytes: 0, decoded: 0, resolved: 0, dropped: 0 };

	constructor(log: (msg: string) => void) {
		this.#log = log;
	}

	/** The node whose renderer serves guest Vulkan: its frames stream. */
	attach(node: KwNode): void {
		if (this.#stream || this.#closed) return;
		node.openStream("frames").then((s) => {
			if (this.#closed) return s.close();
			this.#stream = s;
			this.#writer = s.writable.getWriter();
			for (const t of this.#subs) this.#subscribe(t);
			this.#log(`[host] vk: frames from kwnode ${node.offer.name}, encoded there, decoded here`);
			void this.#read(s.readable);
		}, (e) => this.#log(`[host] vk: no frames stream: ${(e as Error).message}`));
	}

	externalImage(ref: VkExternalRef): ImageBitmap | null {
		const token = Number(ref.id >> 32n);
		if (!this.#subs.has(token)) {
			this.#subs.add(token);
			this.#subscribe(token);
		}
		const b = this.#latest.get(token);
		if (!b) return null;
		this.#latest.delete(token);
		this.stats.resolved++;
		return b;
	}

	close(): void {
		this.#closed = true;
		this.#stream?.close();
		for (const d of this.#dec.values()) try { d.dec.close(); } catch {}
		this.#dec.clear();
		for (const b of this.#latest.values()) b.close();
		this.#latest.clear();
	}

	/** Subscribes again to ask for a key frame (the relay starts a subscription with one). */
	#subscribe(token: number): void {
		if (!this.#writer) return;
		this.#asked.set(token, performance.now());
		const b = new Uint8Array(4);
		new DataView(b.buffer).setUint32(0, token, true);
		void this.#writer.write(b).catch(() => {});
	}

	async #read(readable: ReadableStream<Uint8Array>): Promise<void> {
		const q = new ByteQueue();
		try {
			for await (const chunk of readable as unknown as AsyncIterable<Uint8Array>) {
				q.push(chunk);
				while (q.length >= 4) {
					const len = q.u32(0);
					if (q.length < 4 + len) break;
					q.take(4);
					this.#frame(q.take(len));
				}
			}
		} catch (e) {
			// (the for-await's end cancelled the stream)
			this.#log(`[host] vk: frames stream: ${(e as Error).message}`);
		}
		this.#writer = null;
	}

	#frame(f: Uint8Array): void {
		if (f.length < 14 || f.length < 14 + f[13]!) throw new Error("a frame shorter than its header");
		const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
		const token = dv.getUint32(0, true), key = (f[4]! & 1) !== 0, w = dv.getUint32(5, true), h = dv.getUint32(9, true);
		const codec = utf8.decode(f.subarray(14, 14 + f[13]!));
		// EncodedVideoChunk copies its data.
		const data = f.subarray(14 + f[13]!);
		this.stats.frames++;
		this.stats.bytes += data.length;
		const now = performance.now();
		let d = this.#dec.get(token);
		if (key && (!d || d.codec !== codec || d.w !== w || d.h !== h)) {
			try { d?.dec.close(); } catch {}
			// A connection that ended sends nothing more: its decoder goes once it has been idle a while.
			for (const [t, o] of this.#dec) if (now - o.at > IDLE_DECODER_MS) {
				try { o.dec.close(); } catch {}
				this.#dec.delete(t);
				this.#latest.get(t)?.close();
				this.#latest.delete(t);
				this.#asked.delete(t);
				this.#subs.delete(t);
			}
			const entry = { dec: null as unknown as VideoDecoder, codec, w, h, shown: -1, at: now };
			entry.dec = new VideoDecoder({
				output: (vf) => {
					const ts = vf.timestamp;
					createImageBitmap(vf).then((b) => {
						this.stats.decoded++;
						// Bitmaps may come out of order: an older one never replaces a newer.
						if (this.#closed || this.#dec.get(token) !== entry || ts < entry.shown) {
							b.close();
							this.stats.dropped++;
							return;
						}
						entry.shown = ts;
						const old = this.#latest.get(token);
						if (old) {
							old.close();
							this.stats.dropped++;
						}
						this.#latest.set(token, b);
					}, () => {}).finally(() => vf.close());
				},
				error: (e) => {
					this.#log(`[host] vk: frame decoder: ${e.message}`);
					if (this.#dec.get(token) === entry) this.#dec.delete(token);
				},
			});
			entry.dec.configure({ codec, codedWidth: w, codedHeight: h, optimizeForLatency: true });
			d = entry;
			this.#dec.set(token, d);
		}
		if (!d || d.dec.state !== "configured") {
			// No decoder (it failed, or went idle): delta frames are of no use until a key frame, asked for at most every second.
			if (now - (this.#asked.get(token) ?? -Infinity) > 1000) this.#subscribe(token);
			return;
		}
		d.at = now;
		try {
			d.dec.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: this.stats.frames, data }));
		} catch (e) {
			this.#log(`[host] vk: frame decode: ${(e as Error).message}`);
		}
	}
}

const IDLE_DECODER_MS = 10_000;
const utf8 = new TextDecoder();
