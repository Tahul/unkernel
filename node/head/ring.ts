// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A program's kept output: the last `cap` bytes, as the chunks they came
// in (the oldest one cut), addressed by offsets that count every byte ever
// pushed. Single-threaded (the head's event loop); the chunks are kept as
// given, so a caller must not reuse their buffers.

export interface Chunk {
	/** HEAD_STDOUT or HEAD_STDERR. */
	stream: number;
	data: Uint8Array;
}

export class Ring {
	#parts: Chunk[] = [];
	#size = 0;
	/** Bytes ever pushed: the offset of the next byte. */
	total = 0;
	readonly cap: number;

	constructor(cap: number) {
		this.cap = cap;
	}

	/** The offset of the oldest byte kept. */
	get start(): number {
		return this.total - this.#size;
	}

	/** Drops what it keeps (the offsets go on). */
	forget(): void {
		this.#parts = [];
		this.#size = 0;
	}

	push(stream: number, data: Uint8Array): void {
		this.#parts.push({ stream, data });
		this.#size += data.length;
		this.total += data.length;
		while (this.#size > this.cap) {
			const p = this.#parts[0]!;
			const cut = Math.min(p.data.length, this.#size - this.cap);
			if (cut === p.data.length) this.#parts.shift();
			else p.data = p.data.subarray(cut);
			this.#size -= cut;
		}
	}

	/** The chunks from offset `from` on (`from` at least `start`). */
	*since(from: number): Generator<Chunk> {
		let at = this.start;
		for (const p of this.#parts) {
			const end = at + p.data.length;
			if (end > from) yield { stream: p.stream, data: p.data.subarray(Math.max(0, from - at)) };
			at = end;
		}
	}
}
