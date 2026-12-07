// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A byte stream's chunks read as length-prefixed records (the streams a
// kwnode relays: Vulkan frames, nvidia-smi, EXEC messages, kwapp's
// stdout). A record within one chunk is a view of it, not a copy (the
// queue never writes into a chunk it was given, so views stay valid). Pure.

export class ByteQueue {
	#parts: Uint8Array[] = [];
	length = 0;

	push(b: Uint8Array): void {
		if (!b.length) return;
		this.#parts.push(b);
		this.length += b.length;
	}

	/** The little-endian u32 at `at` (at + 4 <= length). */
	u32(at: number): number {
		const b = this.#peek(at + 4);
		return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
	}

	/** The first `n` bytes (n <= length), consumed. */
	take(n: number): Uint8Array {
		if (!n) return new Uint8Array(0);
		const out = this.#peek(n).subarray(0, n);
		let left = n;
		while (left) {
			const p = this.#parts[0]!;
			if (p.length > left) {
				this.#parts[0] = p.subarray(left);
				break;
			}
			left -= p.length;
			this.#parts.shift();
		}
		this.length -= n;
		return out;
	}

	/**
	 * The next whole record, consumed; null until one is whole. `typeFirst`:
	 * `u8 type, u32 length, payload` (EXEC messages, node/smi-relay.mjs);
	 * else `u32 length, u8 type, payload` with the type in the length
	 * (node/kwapp's stdout).
	 */
	record(typeFirst: boolean): { type: number; payload: Uint8Array } | null {
		if (this.length < 5) return null;
		const n = typeFirst ? this.u32(1) : this.u32(0) - 1;
		if (n < 0) throw new Error("a record without its type");
		if (this.length < 5 + n) return null;
		const head = this.take(5);
		return { type: head[typeFirst ? 0 : 4]!, payload: this.take(n) };
	}

	/** A view of at least the first `n` bytes: the first chunk, or the first chunks joined into one. */
	#peek(n: number): Uint8Array {
		if (this.#parts[0]!.length >= n) return this.#parts[0]!;
		const joined = new Uint8Array(n);
		let o = 0;
		while (o < n) {
			const p = this.#parts.shift()!;
			const k = Math.min(p.length, n - o);
			joined.set(p.subarray(0, k), o);
			o += k;
			if (k < p.length) this.#parts.unshift(p.subarray(k));
		}
		this.#parts.unshift(joined);
		return joined;
	}
}
