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
// The kernel's log (asm/kwcpu.h, KW_REMOTE_CPUS) says what changed: every
// TLB flush on this CPU and every user page the kernel wrote; before each
// RUN the host re-walks the PTEs in the flushed ranges and sends the
// written pages again. Only when the log overflowed (or a kernel without
// one) does it check every page it holds, bytes included. A kernel path
// that writes user pages without the kernel's uaccess (get_user_pages:
// O_DIRECT reads into user memory) is not in the log.
//
// Lazy write-back: at a tick (KW_EV_BUDGET) the node keeps what it wrote;
// any other event brings it, and so does wasm_remote_sync(), which the
// kernel calls before it touches user memory, flushes or leaves the mm.
// Universal: no node: imports, no DOM.

import { KwNode } from "./kwnode.ts";

/** struct kw_cpu (include/kw_emu.h) field offsets; the same layout in the lowered kernel. */
const CPU_PGD = 8, CPU_IRQ = 16, CPU_BUDGET = 24, CPU_ICOUNT = 32, EV_KIND = 40, EV_ACCESS = 44, EV_ADDR = 48, EV_INSN = 56;
const REGS_SIZE = 800;
const EV_BUDGET = 0, EV_FAULT = 2, EV_INTERRUPT = 6, EV_ILLEGAL = 3;
const PAGE = 4096;
const PTE_V = 1n, PTE_R = 2n, PTE_W = 4n, PTE_X = 8n, PTE_U = 16n, PTE_A = 64n, PTE_D = 128n;
const PPN_MASK = (1n << 44n) - 1n;
const PERM_R = 1, PERM_W = 2, PERM_X = 4;
const T_RUN = 0x10;
/** struct kw_remote_log and kw_remote_wlog (kernel asm/kwcpu.h). */
const LOG_ENTRIES = 256, LOG_WLOG = 8, LOG_SHARED = 16, LOG_E = 24, WLOG_ENTRIES = 256;
/** The RUN quantum while the mm is on other CPUs too: their view of this CPU's writes is this late. */
const SHARED_QUANTUM_NS = 2_000_000n;
const RUN_DROP = 1, RUN_LAZY = 2;
const ENC_ZERO = 0, ENC_RAW = 1, ENC_RLE = 2, ENC_XOR_RLE = 3;

interface Held {
	pfn: number;
	perm: number;
	copy: Uint8Array;
}

export interface RemoteCpuOptions {
	/** Pages kept on the node (and copied here); beyond it the oldest are invalidated. Default 16384 (64 MiB). */
	maxHeld?: number;
	/** Pages sent with a missing one (its aligned block); doubles on sequential misses up to 256. Default 16. */
	prefetch?: number;
	/** Longest RUN before the node returns KW_EV_BUDGET (the kernel's tick on this CPU), ms. Default 20. */
	quantumMs?: number;
	log?: (msg: string) => void;
}

export interface RemoteCpuStats {
	runs: number;
	syncs: number;
	scans: number;
	ticks: number;
	localMs: number;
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
	readonly stats: RemoteCpuStats = { runs: 0, syncs: 0, scans: 0, ticks: 0, localMs: 0, waitMs: 0, pagesSent: 0, pushes: 0, invalidations: 0, dirty: 0, interrupts: 0 };
	#node: KwNode;
	#core: number;
	#u8: Uint8Array;
	#dv: DataView;
	#i64: BigInt64Array;
	#i32: Int32Array;
	#held = new Map<number, Held>();
	#heldPgd = -1n;
	/** The running mm's generation (asm/kwcpu.h); its pages are #held. */
	#gen = -1n;
	/** The pages of the other mms this CPU ran, by generation. */
	#spaces = new Map<bigint, { pgd: bigint; held: Map<number, Held>; wrote: Set<number>; moved: bigint }>();
	/** The running mm's migration count when this CPU last ran it (asm/kwcpu.h). */
	#moved = -1n;
	/** Pages of the running mm the kernel wrote while another ran (ptrace), checked at its next run. */
	#wrote = new Set<number>();
	/** Which mm the node's pages of each page table are from. */
	#nodeGen = new Map<bigint, bigint>();
	#faultVa: number | null = null;
	#window = 0;
	#nextSeq = -1;
	#prefetch: number;
	#maxHeld: number;
	#quantumNs: bigint;
	#log: (msg: string) => void;
	#dead = false;
	/** The kernel's struct kw_remote_log for this CPU (0: none, check everything). */
	#klog = 0;
	/** The node may keep pages written at the last tick (lazy write-back). */
	#nodeDirty = false;
	/** The last kw_remote_wlog.seq read. */
	#wseq = -1n;
	#warnedShared = false;
	/** KWNODE_STATS=1 (Node): the stats in the log every 2 s. */
	#statsAt = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.KWNODE_STATS ? performance.now() : -1;

	constructor(memory: WebAssembly.Memory, node: KwNode, core: number, opts: RemoteCpuOptions = {}) {
		this.#node = node;
		this.#core = core;
		this.#u8 = new Uint8Array(memory.buffer);
		this.#dv = new DataView(memory.buffer);
		this.#i64 = new BigInt64Array(memory.buffer);
		this.#i32 = new Int32Array(memory.buffer);
		this.#prefetch = Math.max(1, opts.prefetch ?? 16);
		this.#maxHeld = opts.maxHeld ?? 16384;
		this.#quantumNs = BigInt(Math.round((opts.quantumMs ?? 20) * 1e6));
		this.#log = opts.log ?? ((m) => console.error(m));
	}

	/** wasm_remote_cpu(log): where the kernel logs what the node must see. */
	setLog(addr: number): void {
		this.#klog = addr;
	}

	/** wasm_remote_sync(): the pages the node kept come home (nothing to do if it keeps none). */
	async sync(): Promise<void> {
		if (!this.#nodeDirty || this.#dead) return;
		this.#nodeDirty = false;
		this.stats.syncs++;
		try {
			const f = await this.#node.sync(this.#core, (d) => this.#applyDirty(d, 4, this.#heldPgd));
			this.#applyDirty(f, 4, this.#heldPgd);
		} catch (e) {
			this.#log(`[host] remote CPU (kwnode core ${this.#core}): ${(e as Error).message}`);
			this.#dead = true;
		}
	}

	/** `u32 n, pages` at f[o]: the node's writes into the frames the pages came from. */
	#applyDirty(f: Uint8Array, o: number, pgd: bigint): number {
		const r = new DataView(f.buffer, f.byteOffset, f.byteLength);
		const n = r.getUint32(o, true);
		o += 4;
		const tmp = new Uint8Array(PAGE);
		for (let i = 0; i < n; i++) {
			const va = Number(r.getBigUint64(o, true));
			o += 8;
			const h = this.#held.get(va);
			if (!h) {
				// Never sent, or dropped: nowhere to put it (and a bug on one side).
				this.#log(`[host] kwnode: a written page at 0x${va.toString(16)} that this CPU does not hold; dropped`);
				o = decodePage(f, o, tmp);
				continue;
			}
			tmp.set(h.copy);
			o = decodePage(f, o, tmp);
			this.#u8.set(tmp, h.pfn * PAGE);
			h.copy.set(tmp);
			const s = this.#slot(pgd, va);
			if (s >= 0 && Number((this.#pteAt(s) >> 10n) & PPN_MASK) === h.pfn) Atomics.or(this.#i64, s / 8, PTE_A | PTE_D);
		}
		this.stats.dirty += n;
		return o;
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

	/**
	 * Mapped for user mode: [pfn, perm, slot] (the permission the node may
	 * use). `touch` (a page sent) sets A, as the access a CPU makes; a check
	 * must not, or reclaim never finds an old page (it clears A to age them).
	 */
	#mapped(pgd: bigint, va: number, touch = false): [number, number, number] | null {
		const s = this.#slot(pgd, va);
		if (s < 0) return null;
		let e = this.#pteAt(s);
		if ((e & (PTE_V | PTE_U)) !== (PTE_V | PTE_U)) return null;
		if (touch && !(e & PTE_A)) e = Atomics.or(this.#i64, s / 8, PTE_A) | PTE_A;
		let perm = 0;
		if (e & PTE_R) perm |= PERM_R;
		if (e & PTE_W && e & PTE_D) perm |= PERM_W | PERM_R;
		if (e & PTE_X) perm |= PERM_X;
		return [Number((e >> 10n) & PPN_MASK), perm, s];
	}

	#addPage(f: Frame, pgd: bigint, va: number): boolean {
		const m = this.#mapped(pgd, va, true);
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
		// The slice is the CPU's (traps.c): kernel entries use it up, and a
		// budget of 0 ends the run at once, as kw_run does. Without it a task
		// that only makes syscalls never lets the timers run here.
		if (dv.getBigUint64(cpu + CPU_BUDGET, true) === 0n) {
			dv.setUint32(cpu + EV_KIND, EV_BUDGET, true);
			return EV_BUDGET;
		}
		const tStart = performance.now();
		const pgd = dv.getBigUint64(cpu + CPU_PGD, true);
		const f = new Frame();
		f.u8(T_RUN);
		f.u8(0);
		f.u16(this.#core);
		f.u64(pgd);
		const quantumAt = f.n;
		f.u64(this.#quantumNs);
		// The kernel's log: flushes, written pages, and which mm runs (a
		// switch names it by its generation, which a page table's address is
		// not: a new mm may get a dead one's page table and frames).
		const L = this.#klog;
		const nLog = L ? dv.getUint32(L, true) : 0;
		let overflow = !L || dv.getUint32(L + 4, true) !== 0;
		// The mm runs on other CPUs too: no copies kept across runs, writes
		// home at every event and at least every 2 ms (node/README.md).
		const shared = L !== 0 && dv.getUint32(L + LOG_SHARED, true) !== 0;
		let gen = this.#gen;
		let moved = -1n;
		// The log is in order: a write or a flush belongs to the mm that ran when
		// it was logged, and a switch (2) comes between one mm's and the next's.
		// What belongs to an mm that no longer runs here is checked at its next run.
		const byGen = new Map<bigint, { all: boolean; written: Set<number>; ranges: [number, number][] }>();
		const bucket = (g: bigint) => {
			let b = byGen.get(g);
			if (!b) byGen.set(g, b = { all: false, written: new Set(), ranges: [] });
			return b;
		};
		for (let i = 0; i < Math.min(nLog, LOG_ENTRIES); i++) {
			const s = Number(dv.getBigUint64(L + LOG_E + i * 16, true)), e = dv.getBigUint64(L + LOG_E + 8 + i * 16, true);
			if (!e) bucket(gen).all = true;
			else if (s === 2) gen = e;
			else if (s === 4) moved = e;
			else if (s % 2) bucket(gen).written.add(s - 1);
			else bucket(gen).ranges.push([s, Number(e)]);
		}
		if (L) {
			dv.setUint32(L, 0, true);
			dv.setUint32(L + 4, 0, true);
		}
		if (!L) gen = pgd; // no log: the page table it is
		const mine = byGen.get(gen) ?? { all: false, written: new Set<number>(), ranges: [] };
		byGen.delete(gen);
		let all = mine.all;
		const written = mine.written;
		const ranges = mine.ranges;
		// Pages the kernel wrote through ptrace or /proc/PID/mem, on any CPU.
		const wrote: [bigint, number][] = [];
		const W = L ? Number(dv.getBigUint64(L + LOG_WLOG, true)) : 0;
		if (W) {
			const seq = dv.getBigUint64(W, true);
			if (this.#wseq < 0n) this.#wseq = seq;
			if (seq - this.#wseq > BigInt(WLOG_ENTRIES - 16)) overflow = true;
			else for (let q = this.#wseq; q < seq; q++) {
				const at = W + 8 + Number(q % BigInt(WLOG_ENTRIES)) * 16;
				wrote.push([dv.getBigUint64(at, true), Number(dv.getBigUint64(at + 8, true))]);
			}
			this.#wseq = seq;
		}
		// Pages are kept per mm, here and on the node (per page table there).
		if (gen !== this.#gen || pgd !== this.#heldPgd) {
			if (this.#heldPgd >= 0n) this.#spaces.set(this.#gen, { pgd: this.#heldPgd, held: this.#held, wrote: this.#wrote, moved: this.#moved });
			const sp = this.#spaces.get(gen);
			this.#held = sp && sp.pgd === pgd ? sp.held : new Map();
			this.#wrote = sp && sp.pgd === pgd ? sp.wrote : new Set();
			this.#moved = sp && sp.pgd === pgd ? sp.moved : -1n;
			this.#spaces.delete(gen);
			// A page table now this mm's is no other mm's: those are dead.
			for (const [g, s] of this.#spaces) if (s.pgd === pgd) this.#spaces.delete(g);
			while (this.#spaces.size > 64) this.#spaces.delete(this.#spaces.keys().next().value!);
			this.#gen = gen;
			this.#heldPgd = pgd;
		}
		// Another mm's writes and flushes logged here before the switch: each page
		// of it the node may hold is checked (bytes and mapping) when it runs again.
		for (const [g, b] of byGen) {
			const sp = this.#spaces.get(g);
			if (!sp) continue;
			for (const va of b.written) sp.wrote.add(va);
			for (const va of sp.held.keys()) if (b.all || b.ranges.some(([s, e]) => va + PAGE > s && va < e)) sp.wrote.add(va);
		}
		// Written through ptrace: this mm's pages go again, another's are forgotten.
		for (const [g, va] of wrote) {
			if (g === gen) written.add(va);
			else this.#spaces.get(g)?.wrote.add(va);
		}
		for (const va of this.#wrote) written.add(va);
		this.#wrote.clear();
		// The node keeps its pages by page table: another mm's there are no use.
		const drop = this.#nodeGen.get(pgd) !== gen;
		if (drop) {
			this.#nodeGen.set(pgd, gen);
			this.#held.clear();
		}
		// Ran on another CPU since it last ran here: its writes there are in no
		// log this CPU reads, so every page held is checked, bytes too.
		if (moved >= 0n) {
			if (this.#moved >= 0n && moved !== this.#moved) overflow = true;
			this.#moved = moved;
		}
		// Shared: every page held is checked against home, bytes too (other
		// CPUs write without telling this one), so the node reads what they wrote.
		if (shared) {
			overflow = true;
			if (!this.#warnedShared) {
				this.#warnedShared = true;
				this.#log(`[host] remote CPU (kwnode core ${this.#core}): a process runs on it and on other CPUs at once; its memory is kept consistent at run boundaries only: atomic operations and locks across those CPUs are not reliable (node/README.md)`);
			}
		}
		if (shared) new DataView(f.b.buffer).setBigUint64(quantumAt, SHARED_QUANTUM_NS < this.#quantumNs ? SHARED_QUANTUM_NS : this.#quantumNs, true);
		f.u32((drop ? RUN_DROP : 0) | (shared ? 0 : RUN_LAZY));
		f.bytes(this.#u8.subarray(regs, regs + REGS_SIZE));
		// What changed since the last RUN, as invalidations and pages: from the
		// log, or (overflow, no log) from every page held, bytes included.
		const inval: number[] = [];
		const resend: number[] = [];
		const check = (va: number, h: Held, bytes: boolean) => {
			const m = this.#mapped(pgd, va);
			if (!m || m[0] !== h.pfn) inval.push(va);
			else if (m[1] !== h.perm || (bytes && !sameBytes(this.#u8, h.pfn * PAGE, h.copy))) resend.push(va);
		};
		if (overflow) {
			this.stats.scans++;
			for (const [va, h] of this.#held) check(va, h, true);
		} else if (all) {
			for (const [va, h] of this.#held) check(va, h, written.has(va));
		} else {
			const seen = new Set<number>();
			for (const [s, e] of ranges) {
				if ((e - s) / PAGE > this.#held.size) {
					for (const [va, h] of this.#held) if (va >= s && va < e && !seen.has(va)) { seen.add(va); check(va, h, written.has(va)); }
				} else for (let va = s - (s % PAGE); va < e; va += PAGE) {
					const h = this.#held.get(va);
					if (h && !seen.has(va)) { seen.add(va); check(va, h, written.has(va)); }
				}
			}
			for (const va of written) {
				const h = this.#held.get(va);
				if (h && !seen.has(va)) check(va, h, true);
			}
		}
		for (const va of inval) this.#held.delete(va);
		// Evicting: the node may have written the pages at the last tick.
		if (this.#held.size > this.#maxHeld) await this.sync();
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
			// Forward from the faulting page, as the kernel's fault-around (fault.c).
			const base = this.#prefetch * PAGE;
			let first = fva, span = base;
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
		this.stats.localMs += t0 - tStart;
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
			const reply = this.#node.run(f.done(), (d) => this.#applyDirty(d, 4, pgd));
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
		this.#applyDirty(ev, o, pgd);
		// A tick leaves the node's writes there (lazy); any other event brought them.
		this.#nodeDirty = kind === 0;
		if (kind === 0) this.stats.ticks++;
		if (this.#statsAt >= 0 && performance.now() - this.#statsAt > 2000) {
			this.#statsAt = performance.now();
			this.#log(`[host] remote CPU core ${this.#core}: ${JSON.stringify({ ...this.stats, waitMs: Math.round(this.stats.waitMs), localMs: Math.round(this.stats.localMs), held: this.#held.size })}`);
		}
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
