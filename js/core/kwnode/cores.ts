// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A node's cores leased for remote CPUs (node/README.md, Remote cores):
// the owner of the guest leases them (and their share of the node's
// memory), each lease held by its connection; the kernel's CPU threads
// (cpu.ts, RemoteCpu) and the swap disk join it on connections of their
// own, from the RemoteLease that crosses to the kernel's worker.

import { MAX_CPUS } from "../cpu.ts";
import { KwNode } from "../kwnode.ts";
import { describeNode, nodeUrl, redact, type NodeSpec } from "./nodes.ts";

/**
 * A lease of remote CPUs as it crosses threads (structured-cloneable):
 * what the kernel worker needs to start them and to serve the swap disk,
 * each on its own connection that joins the lease.
 */
export interface RemoteLease {
	url: string;
	id: number;
	key: bigint;
	first: number;
	cores: number;
	quantumMs: number;
	swapBytes: number;
}

export function leaseOf(r: RemoteCores): RemoteLease {
	const l = r.node.lease_!;
	return { url: r.url, id: l.id, key: l.key, first: r.first, cores: r.cores, quantumMs: r.quantumMs, swapBytes: l.swapBytes };
}

/** A node's cores leased for remote CPUs (KernelConfig.remote). */
export interface RemoteCores {
	url: string;
	node: KwNode;
	/** The first remote CPU's number: the local CPUs come first. */
	first: number;
	cores: number;
	/** The RUN quantum (the kernel's tick on those CPUs): longer over slow links. */
	quantumMs: number;
}

/**
 * Leases the cores of each node in `nodes` that offers any, in order: at
 * most its spec's `cores`, else `want`, else all it offers, and as many as
 * MAX_CPUS leaves. Each node's CPUs follow the `local` ones and the earlier
 * nodes'. With its cores, a node's share of its free memory: its page
 * caches and the swap store (another guest may lease the rest). Nodes that
 * cannot be reached or leased are skipped with a log line.
 */
export async function leaseRemoteCores(nodes: readonly NodeSpec[], local: number, want: number | undefined, log: (msg: string) => void): Promise<RemoteCores[]> {
	const out: RemoteCores[] = [];
	let next = local;
	for (const spec of nodes) {
		const url = nodeUrl(spec);
		const asked = typeof spec === "string" ? want : spec.cores ?? want;
		if (asked === 0 || next >= MAX_CPUS) continue;
		let node: KwNode | undefined;
		let rtt: number;
		let cores: number;
		try {
			node = await KwNode.connect(url, { client: "unkernel" });
			rtt = await node.ping();
			log(describeNode(node, rtt));
			const o = node.offer;
			cores = Math.min(o.cores, asked ?? o.cores, MAX_CPUS - next);
			if (cores < 1) {
				if (!o.cores) log(`[host] kwnode ${o.name}: no cores free (other guests lease them)`);
				node.close();
				continue;
			}
			// The memory: this many cores' share of what is free, page-aligned.
			await node.lease({ cores, ramBytes: Math.floor(o.ramBytes * cores / o.cores / 4096) * 4096 });
		} catch (e) {
			// A node lost between its hello and its lease is skipped as one that cannot be reached.
			log(`[host] kwnode ${node?.offer.name ?? redact(url)}: ${(e as Error).message}`);
			node?.close();
			continue;
		}
		const o = node.offer;
		const quantumMs = Math.max(20, Math.ceil(rtt * 4));
		log(`[host] kwnode ${o.name}: CPUs ${next}-${next + cores - 1} are its cores (isolated: taskset or numactl puts work there; ${quantumMs} ms ticks)`);
		out.push({ url, node, first: next, cores, quantumMs });
		next += cores;
	}
	return out;
}
