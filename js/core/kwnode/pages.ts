// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A RUN frame being built, and node/PROTOCOL.md's page encodings (Pages):
// FrameBuilder writes pages against zero (zero, runs or raw, as
// node/src/proto.zig Builder.page does), decodePage() reads any encoding,
// XOR runs against the copy it is given. Pure; one per remote CPU thread.

export const PAGE = 4096;
export const ENC_ZERO = 0, ENC_RAW = 1, ENC_RLE = 2, ENC_XOR_RLE = 3;

/** A frame being built, little-endian; reused (KwNode sends a copy), it grows by doubling and never shrinks. */
export class FrameBuilder {
	b: Uint8Array<ArrayBuffer> = new Uint8Array(1 << 16);
	dv = new DataView(this.b.buffer);
	n = 0;

	#grow(k: number): void {
		if (this.n + k <= this.b.length) return;
		let len = this.b.length;
		while (len < this.n + k) len *= 2;
		const nb = new Uint8Array(len);
		nb.set(this.b.subarray(0, this.n));
		this.b = nb;
		this.dv = new DataView(nb.buffer);
	}

	u8(v: number): void {
		this.#grow(1);
		this.b[this.n++] = v;
	}

	u16(v: number): void {
		this.#grow(2);
		this.dv.setUint16(this.n, v, true);
		this.n += 2;
	}

	u32(v: number): void {
		this.#grow(4);
		this.dv.setUint32(this.n, v >>> 0, true);
		this.n += 4;
	}

	/** A u64 from a number (below 2^53: no BigInt allocated). */
	u64(v: number): void {
		this.#grow(8);
		this.dv.setUint32(this.n, v % 2 ** 32, true);
		this.dv.setUint32(this.n + 4, Math.floor(v / 2 ** 32), true);
		this.n += 8;
	}

	u64big(v: bigint): void {
		this.#grow(8);
		this.dv.setBigUint64(this.n, v, true);
		this.n += 8;
	}

	bytes(s: Uint8Array): void {
		this.#grow(s.length);
		this.b.set(s, this.n);
		this.n += s.length;
	}

	/**
	 * A page against zero: zero, runs, or raw. The scan goes by 32-bit words
	 * (`p` is 4-byte aligned): a data run ends at two zero words, its ends
	 * trimmed to the byte.
	 */
	page(p: Uint8Array): void {
		const w = new Int32Array(p.buffer, p.byteOffset, PAGE / 4);
		let iw = 0;
		while (iw < PAGE / 4 && w[iw] === 0) iw++;
		if (iw === PAGE / 4) return this.u8(ENC_ZERO);
		// The worst case (raw) fits: the runs are cut back to it below.
		this.#grow(PAGE * 2);
		const at = this.n;
		this.u8(ENC_RLE);
		let ib = 0;
		while (ib < PAGE) {
			while (iw < PAGE / 4 && w[iw] === 0) iw++;
			let e = iw;
			while (e < PAGE / 4 && (w[e] !== 0 || (e + 1 < PAGE / 4 && w[e + 1] !== 0))) e++;
			let z = iw * 4, end = e * 4;
			while (z < end && p[z] === 0) z++;
			while (end > z && p[end - 1] === 0) end--;
			if (z === end) z = end = PAGE; // only zeros left
			this.u16(z - ib);
			this.u16(end - z);
			this.bytes(p.subarray(z, end));
			ib = end;
			iw = e;
		}
		if (this.n - at > PAGE + 1) {
			this.n = at;
			this.u8(ENC_RAW);
			this.bytes(p);
		}
	}

	view(): Uint8Array<ArrayBuffer> {
		return this.b.subarray(0, this.n);
	}
}

/**
 * Decodes the page at f[o] (any encoding) into `out`, which holds the base
 * for XOR runs; returns the offset after it. Throws on a malformed page.
 */
export function decodePage(f: Uint8Array, o: number, out: Uint8Array): number {
	const enc = f[o++];
	if (enc === ENC_ZERO) {
		out.fill(0);
		return o;
	}
	if (enc === ENC_RAW) {
		if (o + PAGE > f.length) throw new Error("kwnode: a raw page past its frame");
		out.set(f.subarray(o, o + PAGE));
		return o + PAGE;
	}
	if (enc !== ENC_RLE && enc !== ENC_XOR_RLE) throw new Error(`kwnode: bad page encoding ${enc}`);
	if (enc === ENC_RLE) out.fill(0);
	let i = 0;
	while (i < PAGE) {
		if (o + 4 > f.length) throw new Error("kwnode: page runs past their frame");
		const z = f[o]! | (f[o + 1]! << 8), n = f[o + 2]! | (f[o + 3]! << 8);
		o += 4;
		i += z;
		if (i + n > PAGE || o + n > f.length) throw new Error("kwnode: bad page runs");
		if (enc === ENC_RLE) out.set(f.subarray(o, o + n), i);
		else for (let k = 0; k < n; k++) out[i + k]! ^= f[o + k]!;
		o += n;
		i += n;
	}
	return o;
}
