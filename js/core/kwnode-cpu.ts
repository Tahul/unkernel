// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A remote CPU (node/README.md, Remote cores): the kernel's
// wasm_remote_run on one of its CPUs, in that CPU's thread (cpu.ts). The
// kernel runs there as on any CPU; only user code runs on a kwnode core,
// one RUN/EVENT round trip per kernel entry (node/PROTOCOL.md).
//
// The kernel keeps every page. The node holds copies, and this side keeps
// what it sent (frame, permissions, bytes) so that before each RUN it can
// tell the node what changed since: a page whose PTE no longer maps the
// same frame for user mode is invalidated, one whose permissions or bytes
// changed (the kernel's copy_to_user, a COW break, mprotect) is sent again.
// Pages go out with A set in the kernel's PTE; a writable page goes out
// writable only if its PTE is dirty, so the kernel's fault path sets D
// first and dirty tracking stays the kernel's. The pages the node wrote
// come back with every EVENT and land in the frames they were sent from
// (the PTE may be gone by then: a TLB flush interrupted the run, and the
// frame is not freed until this CPU answers it).
// Universal: no node: imports, no DOM.

import { KwNode } from "./kwnode.ts";

/** struct kw_cpu (include/kw_emu.h) field offsets; the same layout in the lowered kernel. */
const CPU_PGD = 8, CPU_IRQ = 16, CPU_BUDGET = 24, CPU_ICOUNT = 32, EV_KIND = 40, EV_ACCESS = 44, EV_ADDR = 48, EV_INSN = 56;
const REGS_SIZE = 800;
const EV_FAULT = 2, EV_INTERRUPT = 6, EV_ILLEGAL = 3;
const PAGE = 4096;
const PTE_V = 1n, PTE_R = 2n, PTE_W = 4n, PTE_X = 8n, PTE_U = 16n, PTE_A = 64n, PTE_D = 128n;
const PPN_MASK = (1n << 44n) - 1n;
const PERM_R = 1, PERM_W = 2, PERM_X = 4;
const T_RUN = 0x10;
const ENC_ZERO = 0, ENC_RAW = 1, ENC_RLE = 2, ENC_XOR_RLE = 3;

interface Held {
	pfn: number;
	perm: number;
	copy: Uint8Array;
}

export interface RemoteCpuOptions {
	/** Pages kept on the node (and copied here); beyond it the oldest are invalidated. Default 4096 (16 MiB). */
	maxHeld?: number;
	/** Pages sent with a missing one (its aligned block); doubles on sequential misses up to 256. Default 16. */
	prefetch?: number;
	/** Longest RUN before the node returns KW_EV_BUDGET (the kernel's tick on this CPU), ms. Default 20. */
	quantumMs?: number;
	log?: (msg: string) => void;
}

export interface RemoteCpuStats {
	runs: number;
	waitMs: number;
	pagesSent: number;
	pushes: number;
	invalidations: number;
	dirty: number;
	interrupts: number;
}

class Frame {
	b: Uint8Array<ArrayBuffer> = new Uint8Array(1 << 16);
	n = 0;
	#grow(k: number): void {
		if (this.n + k <= this.b.length) return;
		let len = this.b.length;
		while (len < this.n + k) len *= 2;
		const nb = new Uint8Array(len);
		nb.set(this.b.subarray(0, this.n));
		this.b = nb;
	}
	u8(v: number): void {
		this.#grow(1);
		this.b[this.n++] = v;
	}
	u16(v: number): void {
		this.u8(v & 0xff);
		this.u8(v >> 8);
	}
	u32(v: number): void {
		this.#grow(4);
		new DataView(this.b.buffer).setUint32(this.n, v >>> 0, true);
		this.n += 4;
	}
	u64(v: bigint | number): void {
		this.#grow(8);
		new DataView(this.b.buffer).setBigUint64(this.n, BigInt(v), true);
		this.n += 8;
	}
	bytes(s: Uint8Array): void {
		this.#grow(s.length);
		this.b.set(s, this.n);
		this.n += s.length;
	}
	/** A page against zero: zero, runs, or raw (proto.zig Builder.page). */
	page(p: Uint8Array): void {
		let nz = -1;
		for (let i = 0; i < PAGE; i++) if (p[i]) { nz = i; break; }
		if (nz < 0) return this.u8(ENC_ZERO);
		const at = this.n;
		this.u8(ENC_RLE);
		let i = 0;
		while (i < PAGE) {
			let z = i;
			while (z < PAGE && p[z] === 0) z++;
			let e = z;
			while (e < PAGE) {
				if (p[e] !== 0) { e++; continue; }
				let k = e;
				while (k < PAGE && k < e + 8 && p[k] === 0) k++;
				if (k === PAGE || k === e + 8) break;
				e = k;
			}
			this.u16(z - i);
			this.u16(e - z);
			this.bytes(p.subarray(z, e));
			i = e;
		}
		if (this.n - at > PAGE + 1) {
			this.n = at;
			this.u8(ENC_RAW);
			this.bytes(p);
		}
	}
	done(): Uint8Array<ArrayBuffer> {
		return this.b.slice(0, this.n);
	}
}

/** Decodes a page (any encoding) into `out`, which holds the base for XOR; returns the next offset. */
function decodePage(f: Uint8Array, o: number, out: Uint8Array): number {
	const enc = f[o++]!;
	if (enc === ENC_ZERO) {
		out.fill(0);
		return o;
	}
	if (enc === ENC_RAW) {
		out.set(f.subarray(o, o + PAGE));
		return o + PAGE;
	}
	if (enc !== ENC_RLE && enc !== ENC_XOR_RLE) throw new Error(`kwnode: bad page encoding ${enc}`);
	if (enc === ENC_RLE) out.fill(0);
	let i = 0;
	while (i < PAGE) {
		const z = f[o]! | (f[o + 1]! << 8), n = f[o + 2]! | (f[o + 3]! << 8);
		o += 4;
		i += z;
		if (i + n > PAGE) throw new Error("kwnode: bad page runs");
		if (enc === ENC_RLE) out.set(f.subarray(o, o + n), i);
		else for (let k = 0; k < n; k++) out[i + k]! ^= f[o + k]!;
		o += n;
		i += n;
	}
	return o;
}

export class RemoteCpu {
	readonly stats: RemoteCpuStats = { runs: 0, waitMs: 0, pagesSent: 0, pushes: 0, invalidations: 0, dirty: 0, interrupts: 0 };
	#node: KwNode;
	#core: number;
	#u8: Uint8Array;
	#dv: DataView;
	#i64: BigInt64Array;
	#i32: Int32Array;
	#held = new Map<number, Held>();
	#heldPgd = -1n;
	#faultVa: number | null = null;
	#window = 0;
	#nextSeq = -1;
	#prefetch: number;
	#maxHeld: number;
	#quantumNs: bigint;
	#log: (msg: string) => void;
	#dead = false;

	constructor(memory: WebAssembly.Memory, node: KwNode, core: number, opts: RemoteCpuOptions = {}) {
		this.#node = node;
		this.#core = core;
		this.#u8 = new Uint8Array(memory.buffer);
		this.#dv = new DataView(memory.buffer);
		this.#i64 = new BigInt64Array(memory.buffer);
		this.#i32 = new Int32Array(memory.buffer);
		this.#prefetch = Math.max(1, opts.prefetch ?? 16);
		this.#maxHeld = opts.maxHeld ?? 4096;
		this.#quantumNs = BigInt(Math.round((opts.quantumMs ?? 20) * 1e6));
		this.#log = opts.log ?? ((m) => console.error(m));
	}

	/** The leaf PTE's linear address for `va` under `pgd`, or -1. */
	#slot(pgd: bigint, va: number): number {
		let table = Number(pgd);
		const v = BigInt(va);
		for (let level = 3; level > 0; level--) {
			const idx = Number((v >> BigInt(12 + 9 * level)) & 511n);
			const e = this.#i64[(table + idx * 8) / 8]!;
			if (!(e & PTE_V) || e & (PTE_R | PTE_W | PTE_X)) return -1;
			table = Number(((e >> 10n) & PPN_MASK) << 12n);
		}
		return table + Number((v >> 12n) & 511n) * 8;
	}

	#pteAt(slot: number): bigint {
		return Atomics.load(this.#i64, slot / 8);
	}

	/** Mapped for user mode: [pfn, perm] with A set (and the permission the node may use). */
	#mapped(pgd: bigint, va: number): [number, number, number] | null {
		const s = this.#slot(pgd, va);
		if (s < 0) return null;
		let e = this.#pteAt(s);
		if ((e & (PTE_V | PTE_U)) !== (PTE_V | PTE_U)) return null;
		if (!(e & PTE_A)) e = Atomics.or(this.#i64, s / 8, PTE_A) | PTE_A;
		let perm = 0;
		if (e & PTE_R) perm |= PERM_R;
		if (e & PTE_W && e & PTE_D) perm |= PERM_W | PERM_R;
		if (e & PTE_X) perm |= PERM_X;
		return [Number((e >> 10n) & PPN_MASK), perm, s];
	}

	#addPage(f: Frame, pgd: bigint, va: number): boolean {
		const m = this.#mapped(pgd, va);
		if (!m) return false;
		const [pfn, perm] = m;
		const src = this.#u8.subarray(pfn * PAGE, pfn * PAGE + PAGE);
		const copy = new Uint8Array(src);
		f.u64(va);
		f.u8(perm);
		f.page(copy);
		this.#held.delete(va); // re-insert: Map order is the eviction order
		this.#held.set(va, { pfn, perm, copy });
		this.stats.pagesSent++;
		return true;
	}

	/** wasm_remote_run(cpu, regs): one RUN, its EVENT into *cpu and *regs; returns the event kind. */
	async run(cpu: number, regs: number): Promise<number> {
		const dv = this.#dv;
		const irqAddr = Number(dv.getBigUint64(cpu + CPU_IRQ, true));
		const irqIdx = irqAddr >> 2;
		if (this.#dead) return this.#fail(cpu);
		// Pending already: kw_run would return at once, and so does this.
		if (irqAddr && Atomics.load(this.#i32, irqIdx)) {
			dv.setUint32(cpu + EV_KIND, EV_INTERRUPT, true);
			return EV_INTERRUPT;
		}
		const pgd = dv.getBigUint64(cpu + CPU_PGD, true);
		const f = new Frame();
		f.u8(T_RUN);
		f.u8(0);
		f.u16(this.#core);
		f.u64(pgd);
		f.u64(this.#quantumNs);
		let drop = false;
		if (pgd !== this.#heldPgd) {
			// Another address space: the node's pages of the last one are no use.
			drop = true;
			this.#held.clear();
			this.#heldPgd = pgd;
		}
		f.u32(drop ? 1 : 0);
		f.bytes(this.#u8.subarray(regs, regs + REGS_SIZE));
		// What changed since the last RUN, as invalidations and pages.
		const inval: number[] = [];
		const resend: number[] = [];
		for (const [va, h] of this.#held) {
			const m = this.#mapped(pgd, va);
			if (!m || m[0] !== h.pfn) {
				inval.push(va);
				continue;
			}
			if (m[1] !== h.perm || !sameBytes(this.#u8, h.pfn * PAGE, h.copy)) resend.push(va);
		}
		for (const va of inval) this.#held.delete(va);
		while (this.#held.size > this.#maxHeld) {
			const va = this.#held.keys().next().value!;
			this.#held.delete(va);
			inval.push(va);
		}
		f.u32(inval.length);
		const nAt = f.n;
		f.u32(0);
		for (const va of inval) {
			f.u64(va);
			f.u64(va + PAGE);
		}
		this.stats.invalidations += inval.length;
		let n = 0;
		for (const va of resend) if (this.#addPage(f, pgd, va)) n++;
		this.stats.pushes += n;
		if (this.#faultVa !== null) {
			const fva = this.#faultVa;
			this.#faultVa = null;
			const base = this.#prefetch * PAGE;
			let first = fva - (fva % base), span = base;
			if (fva === this.#nextSeq) {
				this.#window = Math.min(Math.max(this.#window * 2, base * 2), 256 * PAGE);
				first = fva;
				span = this.#window;
			} else this.#window = base;
			this.#nextSeq = first + span;
			if (this.#addPage(f, pgd, fva)) n++;
			for (let va = first; va < first + span; va += PAGE)
				if (va !== fva && !this.#held.has(va) && this.#addPage(f, pgd, va)) n++;
		}
		new DataView(f.b.buffer).setUint32(nAt, n, true);

		// Send, and pass an IPI on as INTERRUPT while the node runs.
		const t0 = performance.now();
		let finished = false;
		const watch = async () => {
			if (!irqAddr) return;
			while (!finished) {
				const w = Atomics.waitAsync(this.#i32, irqIdx, 0);
				if (w.async) await w.value;
				if (finished) return;
				if (Atomics.load(this.#i32, irqIdx)) {
					this.stats.interrupts++;
					this.#node.interrupt(this.#core);
					return;
				}
			}
		};
		let ev: Uint8Array;
		try {
			const reply = this.#node.run(f.done());
			void watch();
			ev = await reply;
		} catch (e) {
			this.#log(`[host] remote CPU (kwnode core ${this.#core}): ${(e as Error).message}`);
			this.#dead = true;
			return this.#fail(cpu);
		} finally {
			finished = true;
			// Wake the waitAsync above (it watches the kernel's word, which a notify does not change).
			if (irqAddr) Atomics.notify(this.#i32, irqIdx);
		}
		this.stats.waitMs += performance.now() - t0;
		this.stats.runs++;

		const r = new DataView(ev.buffer, ev.byteOffset, ev.byteLength);
		let o = 4;
		const kind = r.getUint32(o, true);
		dv.setUint32(cpu + EV_KIND, kind, true);
		dv.setUint32(cpu + EV_ACCESS, r.getUint32(o + 4, true), true);
		dv.setBigUint64(cpu + EV_ADDR, r.getBigUint64(o + 8, true), true);
		dv.setBigUint64(cpu + EV_INSN, r.getBigUint64(o + 16, true), true);
		dv.setBigUint64(cpu + CPU_ICOUNT, dv.getBigUint64(cpu + CPU_ICOUNT, true) + r.getBigUint64(o + 24, true), true);
		o += 32;
		this.#u8.set(ev.subarray(o, o + REGS_SIZE), regs);
		o += REGS_SIZE;
		const nDirty = r.getUint32(o, true);
		o += 4;
		const tmp = new Uint8Array(PAGE);
		for (let i = 0; i < nDirty; i++) {
			const va = Number(r.getBigUint64(o, true));
			o += 8;
			const h = this.#held.get(va);
			if (!h) throw new Error(`kwnode: a dirty page at 0x${va.toString(16)} that was never sent`);
			tmp.set(h.copy);
			o = decodePage(ev, o, tmp);
			this.#u8.set(tmp, h.pfn * PAGE);
			h.copy.set(tmp);
			const s = this.#slot(pgd, va);
			if (s >= 0 && Number((this.#pteAt(s) >> 10n) & PPN_MASK) === h.pfn) Atomics.or(this.#i64, s / 8, PTE_A | PTE_D);
		}
		this.stats.dirty += nDirty;
		if (kind === EV_FAULT) this.#faultVa = Number(r.getBigUint64(4 + 8, true)) - (Number(r.getBigUint64(4 + 8, true)) % PAGE);
		// The budget is the node's; the kernel sees it used at KW_EV_BUDGET.
		if (kind === 0) dv.setBigUint64(cpu + CPU_BUDGET, 0n, true);
		return kind;
	}

	/** The node is gone: the task gets SIGILL at its pc (the grace window is not implemented yet). */
	#fail(cpu: number): number {
		this.#dv.setUint32(cpu + EV_KIND, EV_ILLEGAL, true);
		this.#dv.setBigUint64(cpu + EV_INSN, 0n, true);
		return EV_ILLEGAL;
	}
}

function sameBytes(mem: Uint8Array, at: number, copy: Uint8Array): boolean {
	// 8 bytes at a time where both are aligned (frames are).
	const a = new BigUint64Array(mem.buffer, mem.byteOffset + at, PAGE / 8);
	const b = new BigUint64Array(copy.buffer, copy.byteOffset, PAGE / 8);
	for (let i = 0; i < PAGE / 8; i++) if (a[i] !== b[i]) return false;
	return true;
}
