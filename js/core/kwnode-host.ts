// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// createKernel's `nodes` (node/README.md): the guest's GPU ports served
// from a kwnode's renderers, and a node's cores leased for remote CPUs.
//
// serveRemoteGpu carries the guest's Vulkan (vsock port 1018, vk.ts) and
// virgl (1019, gl.ts) streams to the node's renderers byte for byte: the
// guest's ICD and vtest bridge do not know the renderer is remote.

import { F_DISCARD, type BlockDevice } from "./block.ts";
import { MAX_CPUS } from "./cpu.ts";
import { GL_FORWARDER, GL_PORT } from "./gl.ts";
import { KwNode } from "./kwnode.ts";
import { guestRun } from "./mounts.ts";
import { VK_PORT } from "./vk.ts";
import type { Vsock, VsockConnection, VsockListener } from "./vsock.ts";

export interface RemoteGpuOptions {
	/** Carry guest Vulkan (port 1018) to the node; default: if the node offers it. */
	vk?: boolean;
	/** Carry guest virgl (port 1019) to the node and start the guest's vtest forwarder; default: if offered. */
	gl?: boolean;
	log?: (msg: string) => void;
}

/** Serves the guest's GPU ports from `node`'s renderers until close(). */
export function serveRemoteGpu(vsock: Vsock, node: KwNode, opts: RemoteGpuOptions = {}): { close(): void; ready: Promise<void> } {
	const log = opts.log ?? ((m: string) => console.error(m));
	const listeners: VsockListener[] = [];
	const conns = new Set<VsockConnection>();
	const pipe = (kind: "vk" | "gl") => (conn: VsockConnection) => {
		conns.add(conn);
		node.openStream(kind).then(async (s) => {
			// Half-closes pass through both ways; done when both directions are.
			const up = conn.readable.pipeTo(s.writable).catch(() => {});
			const down = s.readable.pipeTo(conn.writable as WritableStream<Uint8Array>).catch(() => {});
			await Promise.race([Promise.all([up, down]), conn.closed.then((how) => how === "reset" ? undefined : new Promise(() => {}))]);
			s.close();
			conn.close();
		}, (e) => {
			log(`[host] kwnode ${kind}: ${(e as Error).message}`);
			conn.reset();
		}).finally(() => conns.delete(conn));
	};
	const vk = opts.vk ?? node.offer.gpuVk;
	const gl = opts.gl ?? node.offer.gpuGl;
	if (vk) {
		listeners.push(vsock.listen(VK_PORT, pipe("vk")));
		log(`[host] vk: the renderer of kwnode ${node.offer.name}, on vsock port ${VK_PORT}`);
	}
	let ready = Promise.resolve();
	if (gl) {
		listeners.push(vsock.listen(GL_PORT, pipe("gl")));
		log(`[host] gl: the vtest renderer of kwnode ${node.offer.name}, on vsock port ${GL_PORT}`);
		ready = guestRun(vsock, GL_FORWARDER[0]!, [...GL_FORWARDER.slice(1), "bridge", "--link", `vsock:2:${GL_PORT}`, "--daemon"], 60000)
			.then((r) => {
				if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${r.exitCode}`);
			})
			.catch((e) => log(`[host] gl: cannot start the guest's forwarder: ${(e as Error).message}`));
	}
	return {
		ready,
		close() {
			for (const l of listeners) l.close();
			for (const c of conns) c.reset();
		},
	};
}

/** createKernel's `nodes`: connects to each, leases its GPU and serves the guest's GPU ports from it. */
export function startNodes(urls: readonly string[], vsock: Vsock | undefined, local: { vk: boolean; gl: boolean }, log: (msg: string) => void, connected?: RemoteCores): { close(): void; ready: Promise<KwNode[]> } {
	const nodes: KwNode[] = [];
	const served: { close(): void }[] = [];
	let closed = false;
	const ready = (async () => {
		for (const url of urls) {
			let node: KwNode;
			const mine = connected?.url === url;
			try {
				node = mine ? connected.node : await KwNode.connect(url, { client: "unkernel" });
			} catch (e) {
				log(`[host] kwnode ${redact(url)}: ${(e as Error).message}`);
				continue;
			}
			if (closed) {
				node.close();
				break;
			}
			nodes.push(node);
			const o = node.offer;
			if (!mine) {
				log(describeNode(node, await node.ping()));
				if (o.cores) log(`[host] kwnode ${o.name}: its cores are not used (cpus: 1, nodeCores: 0, a UP kernel, or another node has them); using its GPU only`);
			}
			// One node serves each GPU port: the first that offers it, unless the guest has a local renderer.
			const vk = o.gpuVk && !local.vk;
			const gl = o.gpuGl && !local.gl;
			local.vk ||= vk;
			local.gl ||= gl;
			if (!vsock || (!vk && !gl)) continue;
			try {
				if (!node.lease_) await node.lease({ cores: 0 });
			} catch (e) {
				log(`[host] kwnode ${o.name}: ${(e as Error).message}`);
				continue;
			}
			served.push(serveRemoteGpu(vsock, node, { vk, gl, log }));
		}
		return nodes;
	})();
	return {
		ready,
		close() {
			closed = true;
			for (const s of served) s.close();
			for (const n of nodes) n.close();
		},
	};
}

function redact(url: string): string {
	return url.replace(/#.*$/, "");
}

function describeNode(node: KwNode, rttMs: number): string {
	const o = node.offer;
	return `[host] kwnode ${o.name} (${o.arch}): ${o.cores} cores, ${Math.round(o.ramBytes / 2 ** 20)} MiB, GPU ${[o.gpuVk && "Vulkan", o.gpuGl && "GL"].filter(Boolean).join(" + ") || "none"}, ${rttMs.toFixed(1)} ms round trip`;
}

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
 * Leases the cores of the first node in `urls` that offers any, at most
 * `want` (all it offers by default) and as many as MAX_CPUS leaves next
 * to `local` CPUs; undefined if none could be leased.
 */
export async function leaseRemoteCores(urls: readonly string[], local: number, want: number | undefined, log: (msg: string) => void): Promise<RemoteCores | undefined> {
	for (const url of urls) {
		let node: KwNode;
		try {
			node = await KwNode.connect(url, { client: "unkernel" });
		} catch (e) {
			log(`[host] kwnode ${redact(url)}: ${(e as Error).message}`);
			continue;
		}
		const rtt = await node.ping();
		log(describeNode(node, rtt));
		const cores = Math.min(node.offer.cores, want ?? node.offer.cores, MAX_CPUS - local);
		if (cores < 1) {
			node.close();
			continue;
		}
		try {
			// The memory: each core's page cache on the node.
			await node.lease({ cores, ramBytes: node.offer.ramBytes });
		} catch (e) {
			log(`[host] kwnode ${node.offer.name}: ${(e as Error).message}`);
			node.close();
			continue;
		}
		const quantumMs = Math.max(20, Math.ceil(rtt * 4));
		log(`[host] kwnode ${node.offer.name}: CPUs ${local}-${local + cores - 1} are its cores (isolated: taskset or numactl puts work there; ${quantumMs} ms ticks)`);
		return { url, node, first: local, cores, quantumMs };
	}
	return undefined;
}

/**
 * A lease's swap store as a disk (BlockDevice): the guest uses it as swap,
 * the cold tier of its memory (node/README.md, Remote memory). Requests
 * go over the leasing connection and are answered in order. Its pages
 * live in the node's memory only: they are gone with the lease, and so
 * are the processes whose pages were swapped there.
 */
export class NodeSwapDisk implements BlockDevice {
	readonly size: number;
	readonly flags = F_DISCARD;
	#node: KwNode;

	constructor(node: KwNode, size: number) {
		this.#node = node;
		this.size = size;
	}

	/** The swap disk of `lease` on a connection of its own (the kernel worker's). */
	static async join(lease: RemoteLease): Promise<NodeSwapDisk> {
		const node = await KwNode.connect(lease.url, { client: "unkernel swap" });
		await node.join(lease, 0xffff);
		return new NodeSwapDisk(node, lease.swapBytes);
	}

	async read(off: number, views: Uint8Array[]): Promise<void> {
		const len = views.reduce((n, v) => n + v.length, 0);
		const data = await this.#node.blkRead(off, len);
		let o = 0;
		for (const v of views) {
			v.set(data.subarray(o, o + v.length));
			o += v.length;
		}
	}

	write(off: number, views: Uint8Array[]): Promise<unknown> {
		const len = views.reduce((n, v) => n + v.length, 0);
		const data = new Uint8Array(len);
		let o = 0;
		for (const v of views) {
			data.set(v, o);
			o += v.length;
		}
		return this.#node.blkWrite(off, data);
	}

	discard(off: number, len: number): Promise<unknown> {
		return this.#node.blkDiscard(off, len);
	}
}
