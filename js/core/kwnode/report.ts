// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// KernelHandle.nodeStats() (node/README.md, Traffic): what crossed to each
// node, counted at both ends: this side's connections (KwNode.traffic(),
// the remote CPUs' and swap disks' from InstanceStats.kwnode) and the
// node's STATS, put together; formatNodeReport() is the CLI's --node-stats.

import type { KwNode, KwNodeCount, KwNodeStats, KwNodeTraffic } from "../kwnode.ts";
import type { InstanceStats } from "../instance.ts";
import type { RemoteCpuReport } from "./cpu.ts";
import type { RemoteFrames } from "./frames.ts";

/** KernelHandle.nodeStats(): what crossed to each node, counted at both ends. */
export interface KwNodeReport {
	/** Each node reached, in `nodes` order. */
	nodes: {
		name: string;
		/** The lease this guest holds there (cores, or 0 cores for its GPU), if any. */
		lease?: number;
		/** This side's connection that leased (the GPU streams, the lease). */
		traffic: KwNodeTraffic;
		/** The node's counters (STATS); undefined when it did not answer within 2 s. */
		stats?: KwNodeStats;
	}[];
	/** The remote CPUs and the swap disks, each on a connection of its own (InstanceStats.kwnode). */
	cpus: RemoteCpuReport[];
	swap: { lease: number; traffic: KwNodeTraffic }[];
	/** Encoded Vulkan frames from the node's renderer (RemoteFrames.stats), in browsers. */
	frames?: RemoteFrames["stats"];
}

/** KwNodeReport from the nodes' connections on this thread and the instance's stats. */
export async function nodeReport(nodes: readonly KwNode[], stats: InstanceStats, frames?: RemoteFrames): Promise<KwNodeReport> {
	const timeout = <T>(p: Promise<T>) => {
		let t: ReturnType<typeof setTimeout> | undefined;
		return Promise.race([p, new Promise<undefined>((r) => (t = setTimeout(() => r(undefined), 2000)))]).finally(() => clearTimeout(t));
	};
	const replies = await Promise.all(nodes.map((n) => timeout(n.stats()).catch(() => undefined)));
	return {
		nodes: nodes.map((n, i) => ({ name: n.offer.name, ...(n.lease_ ? { lease: n.lease_.id } : {}), traffic: n.traffic(), stats: replies[i] })),
		cpus: stats.kwnode?.cpus ?? [],
		swap: stats.kwnode?.swap ?? [],
		...(frames ? { frames: { ...frames.stats } } : {}),
	};
}

/** A KwNodeReport as text (the CLI's --node-stats): per node its frames each way, each remote CPU's RUN round trip split, the swap's packing. */
export function formatNodeReport(r: KwNodeReport): string {
	const mib = (b: number) => (b >= 2 ** 20 ? `${(b / 2 ** 20).toFixed(2)} MiB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${b} B`);
	const pad = (s: string | number, n: number) => String(s).padStart(n);
	const lines: string[] = [];
	for (const n of r.nodes) {
		const cpus = r.cpus.filter((c) => n.lease !== undefined && c.lease === n.lease);
		const swap = r.swap.filter((s) => n.lease !== undefined && s.lease === n.lease);
		const all = [n.traffic, ...cpus.map((c) => c.traffic), ...swap.map((s) => s.traffic)];
		lines.push(`[host] kwnode ${n.name}${n.lease !== undefined ? ` (lease ${n.lease})` : ""}: ${all.length} connections from here`);
		lines.push(`  ${"frame".padEnd(12)}${pad("sent", 9)}${pad("bytes", 14)}${pad("received", 10)}${pad("bytes", 14)}`);
		const sum = new Map<string, KwNodeCount>();
		for (const t of all) {
			for (const [name, c] of Object.entries(t.frames)) {
				const s = sum.get(name) ?? { sent: 0, sentBytes: 0, recv: 0, recvBytes: 0 };
				s.sent += c.sent;
				s.sentBytes += c.sentBytes;
				s.recv += c.recv;
				s.recvBytes += c.recvBytes;
				sum.set(name, s);
			}
		}
		const total = { sent: 0, sentBytes: 0, recv: 0, recvBytes: 0 };
		for (const [name, c] of [...sum].sort((a, b) => b[1].sentBytes + b[1].recvBytes - a[1].sentBytes - a[1].recvBytes)) {
			lines.push(`  ${name.padEnd(12)}${pad(c.sent, 9)}${pad(mib(c.sentBytes), 14)}${pad(c.recv, 10)}${pad(mib(c.recvBytes), 14)}`);
			total.sent += c.sent;
			total.sentBytes += c.sentBytes;
			total.recv += c.recv;
			total.recvBytes += c.recvBytes;
		}
		lines.push(`  ${"total".padEnd(12)}${pad(total.sent, 9)}${pad(mib(total.sentBytes), 14)}${pad(total.recv, 10)}${pad(mib(total.recvBytes), 14)}`);
		for (const [kind, c] of Object.entries(n.traffic.streams)) lines.push(`  ${kind} stream: ${c.sent} writes (${mib(c.sentBytes)}) sent, ${c.recv} DATA (${mib(c.recvBytes)}) received`);
		const lease = n.stats?.leases.find((l) => l.id === n.lease);
		if (lease) {
			const t = Object.values(lease.types).reduce((a, c) => ({ in: a.in + c.in_bytes, out: a.out + c.out_bytes }), { in: 0, out: 0 });
			lines.push(`  the node counted ${mib(t.in)} in, ${mib(t.out)} out for the lease (${lease.sessions} of its connections open)`);
		} else if (n.lease !== undefined) lines.push(`  the node's counters: ${n.stats ? "no such lease" : "no answer"}`);
		for (const c of cpus) {
			const s = c.stats, runs = Math.max(1, s.runs);
			const core = lease?.cores_stats.find((x) => x.core === c.core);
			const exec = core ? core.exec_ns / 1e6 : undefined;
			const split = exec === undefined ? "" : ` = node exec ${(exec / runs).toFixed(3)} + network and node ${((s.waitMs - exec) / runs).toFixed(3)}`;
			lines.push(`  CPU ${c.cpu} (core ${c.core}): ${s.runs} runs, per run (ms): prep ${(s.localMs / runs).toFixed(3)}, wait ${(s.waitMs / runs).toFixed(3)}${split}`);
			lines.push(`    events: ${s.syscalls} syscall, ${s.faults} fault, ${s.ticks} tick, ${s.interrupted} interrupt, ${s.otherEvents} other; ${s.syncs} syncs, ${s.scans} full scans; ` +
				`${s.pagesSent} pages sent (${s.pushes} again), ${s.invalidations} invalidated, ${s.dirty} written pages back; ${s.interrupts} IPIs`);
		}
		for (const s of swap) {
			const f = s.traffic.frames;
			const wire = (names: string[], dir: "sentBytes" | "recvBytes") => names.reduce((a, k) => a + (f[k]?.[dir] ?? 0), 0);
			const rd = wire(["BLK_DATA", "BLK_DATAZ"], "recvBytes"), wr = wire(["BLK_WRITE", "BLK_WRITEZ"], "sentBytes");
			const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(0)}%` : "-");
			lines.push(`  swap: read ${mib(s.traffic.swapRead)} (${mib(rd)} received, ${pct(rd, s.traffic.swapRead)}), written ${mib(s.traffic.swapWrite)} (${mib(wr)} sent, ${pct(wr, s.traffic.swapWrite)})`);
		}
	}
	if (r.frames) lines.push(`[host] kwnode Vulkan frames: ${r.frames.frames} received (${mib(r.frames.bytes)}), ${r.frames.decoded} decoded, ${r.frames.resolved} shown, ${r.frames.dropped} dropped`);
	return lines.join("\n");
}
