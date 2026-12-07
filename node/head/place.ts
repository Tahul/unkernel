// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead's placement (node/head/README.md, Placement): which node runs a
// program. Hard constraints first (up, runs programs, the labels asked,
// a GPU if asked, the command found there as a program of the node's
// architecture, resolve.ts), then a score from what the node's probe
// measured (free cores, free memory, its GPU), where /kw is (local or over
// NFS) and the distance; the weights are kwhead.toml's [place].
//
// A placement for a start reserves the cores it counted on the chosen
// node (Reservations) until the node's probe can show them busy, so
// programs placed at once spread. The scores and the reservation are made
// in one synchronous step after the lookups, so placements in flight
// together see each other's reservations.

import type { KwHeadCandidate, KwHeadPlace, KwHeadPlacement } from "../../js/core/kwhead.ts";
import { PATH } from "./exec.ts";
import type { HeadNode } from "./nodes.ts";
import { resolve, type Found } from "./resolve.ts";

export interface Weights {
	/** Points for a node whose cores are all free after the program's (the free share counts; too few free costs as much per missing share of what it wants). */
	cpu: number;
	/** Points for all of its memory free. */
	mem: number;
	/** A GPU node's cost for a program that needs no GPU (keeps it free); for one that does, its GPU's use. */
	gpu: number;
	/** The cost of /kw over the network when the program works in /kw (three times with `io`). */
	data: number;
	/** The cost per millisecond of round trip. */
	rtt: number;
}

export const DEFAULT_WEIGHTS: Weights = { cpu: 100, mem: 20, gpu: 10, data: 20, rtt: 1 };

/** The guest's architecture: a program of it that no node runs runs in the guest. */
const GUEST_ARCH = "aarch64";
/** How long a reservation lasts: two probe reports (every 2 s, each the busy CPUs of the 2 s before). */
const RESERVE_MS = 4000;

/** Cores given to programs placed on a node lately. */
export class Reservations {
	#held: { cores: number; until: number }[] = [];

	add(cores: number): void {
		this.#held.push({ cores, until: Date.now() + RESERVE_MS });
	}

	get cores(): number {
		const now = Date.now();
		this.#held = this.#held.filter((r) => r.until > now);
		return this.#held.reduce((n, r) => n + r.cores, 0);
	}
}

const hasGpu = (l: HeadNode) => l.info.execGpu || l.info.gpuVk || l.info.gpuGl || !!l.info.load?.gpus.length;
const runs = (node: string, prog: string) => prog === "script" || prog === node || (node === "x86_64" && prog === "i386");
const round = (x: number) => Math.round(x * 10) / 10;
const gib = (b: number) => `${(b / 2 ** 30).toFixed(0)} GiB`;

/**
 * Places `argv` (or, without it, a program that needs `want` alone) on one
 * of `links`; `reserve`: the program starts there, reserve its cores.
 */
export async function place(links: readonly HeadNode[], argv: string[] | undefined, cwd: string, env: Record<string, string>, want: KwHeadPlace, w: Weights, reserve = false): Promise<KwHeadPlacement> {
	const t0 = performance.now();
	const out: KwHeadCandidate[] = [];
	const ok: HeadNode[] = [];
	for (const l of links) {
		const i = l.info;
		const label = Object.entries(want.labels ?? {}).find(([k, v]) => i.labels[k] !== v);
		// A program needs the GPU in its sandbox; without one (Docker's --gpus) the machine's GPU does.
		const gpu = argv ? i.execGpu : hasGpu(l);
		const no = !i.up ? `down: ${i.error ?? ""}` : !i.exec ? "does not run programs" : label ? `label ${label[0]} is not ${label[1]}`
			: want.gpu && !gpu ? (argv ? "no GPU for its programs" : "no GPU") : undefined;
		if (no) out.push({ node: l.config.name, note: no });
		else ok.push(l);
	}
	const found = new Map<HeadNode, Found>();
	let local: string | undefined;
	if (argv) {
		const results = await Promise.all(ok.map((l) => resolve(l, argv[0]!, cwd, env.PATH ?? PATH).then((f) => ({ f }), (e: Error) => ({ e }))));
		for (const [k, l] of [...ok.entries()].reverse()) {
			const r = results[k]!;
			const why = "e" in r ? `cannot look for ${argv[0]}: ${r.e.message}` : !r.f ? `no ${argv[0]} there` : !runs(l.info.arch, r.f.arch) ? `${r.f.path} is ${r.f.arch}` : undefined;
			if ("f" in r && r.f?.arch === GUEST_ARCH) local ??= r.f.path;
			if (why) {
				out.push({ node: l.config.name, note: why });
				ok.splice(k, 1);
			} else found.set(l, (r as { f: Found }).f);
		}
	}
	// From here to the reservation: no await.
	const inKw = cwd === "/kw" || cwd.startsWith("/kw/");
	const cores = want.cores ?? 1;
	const scored = new Map<string, HeadNode>();
	for (const l of ok) {
		const i = l.info, load = i.load;
		const terms: Record<string, number> = {};
		const notes: string[] = [];
		if (load) {
			// Cores leased to guests are taken whether they are busy or not; reserved ones will be.
			const reserved = l.reserved.cores;
			const idle = load.cpus - Math.max(load.busy, i.cores - i.coresFree) - reserved;
			const after = idle - cores;
			terms.cpu = round(after >= 0 ? w.cpu * after / load.cpus : w.cpu * after / cores);
			terms.mem = round(w.mem * load.memAvailable / load.memTotal);
			notes.push(`${load.busy}/${load.cpus} cpus busy (load ${load.load1})${reserved ? `, ${reserved} reserved` : ""}`, `${gib(load.memAvailable)}/${gib(load.memTotal)} free`);
		} else notes.push("not measured yet");
		if (want.gpu) {
			const util = load?.gpus.length ? load.gpus.reduce((a, g) => a + g.util, 0) / load.gpus.length : 0;
			terms.gpu = round(-w.gpu * util / 100);
			notes.push(`GPU ${util}% used`);
		} else if (hasGpu(l)) {
			terms.gpu = -w.gpu;
			notes.push("keeps its GPU free");
		}
		if (inKw && load?.kwFs.startsWith("nfs")) {
			terms.data = -w.data * (want.io ? 3 : 1);
			notes.push(`/kw over ${load.kwFs}`);
		}
		const client = want.clientRtt !== undefined;
		const d = client ? want.clientRtt![l.config.name] : i.rttMs;
		if (d !== undefined) {
			terms.rtt = round(-w.rtt * d);
			notes.push(`${d} ms from the ${client ? "client" : "head"}`);
		}
		const f = found.get(l);
		if (f) notes.unshift(`${f.path} (${f.arch})`);
		out.push({ node: l.config.name, score: round(Object.values(terms).reduce((a, b) => a + b, 0)), terms, note: notes.join(", ") });
		scored.set(l.config.name, l);
	}
	out.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
	const best = out[0]?.score === undefined ? undefined : out[0].node;
	if (best && reserve) scored.get(best)!.reserved.add(cores);
	return { ...(best ? { node: best } : local ? { local } : {}), candidates: out, ms: Math.round(performance.now() - t0) };
}

/** One line: the chosen node and the runner-up, with their scores. */
export function summary(p: KwHeadPlacement): string {
	const scored = p.candidates.filter((c) => c.score !== undefined);
	return scored.slice(0, 2).map((c) => `${c.node} ${c.score}`).join(" > ") || "-";
}

/** Why no node was chosen. */
export function refusal(argv: string[] | undefined, p: KwHeadPlacement): string {
	return `no node can run ${argv ? argv[0] : "it"}: ${p.candidates.map((c) => `${c.node}: ${c.note}`).join("; ") || "no nodes"}`;
}
