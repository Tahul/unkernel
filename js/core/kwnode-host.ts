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
import type { HostCommand } from "./commands.ts";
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

/**
 * A kwnode for createKernel's `nodes`: its URL, or the URL, how many of its
 * cores to use (0: none; default nodeCores, else all it offers) and whether
 * to use its GPU (default true): guest Vulkan and GL where the guest has no
 * local renderer, and its nvidia-smi as the guest's `nvidia-smi` command.
 */
export type NodeSpec = string | { url: string; cores?: number; gpu?: boolean };

export const nodeUrl = (n: NodeSpec): string => (typeof n === "string" ? n : n.url);

/**
 * createKernel's `nodes`: connects to each, leases its GPU and serves the
 * guest's GPU ports from it, and the first one's nvidia-smi as the guest's
 * `nvidia-smi` (`addCommand`: the instance's), skipping the GPU of a node
 * whose spec says gpu: false.
 */
export function startNodes(specs: readonly NodeSpec[], vsock: Vsock | undefined, local: { vk: boolean; gl: boolean }, log: (msg: string) => void, connected: readonly RemoteCores[] = [],
	addCommand?: (name: string, handler: HostCommand) => Promise<void>): { close(): void; ready: Promise<KwNode[]> } {
	const nodes: KwNode[] = [];
	const served: { close(): void }[] = [];
	let closed = false;
	let smi = false;
	const ready = (async () => {
		for (const spec of specs) {
			const url = nodeUrl(spec);
			const gpu = typeof spec === "string" || spec.gpu !== false;
			let node: KwNode;
			const mine = connected.find((c) => c.url === url);
			try {
				node = mine ? mine.node : await KwNode.connect(url, { client: "unkernel" });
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
				if (o.cores) log(`[host] kwnode ${o.name}: its cores are not used (cpus: 1, 0 cores asked, a UP kernel, or MAX_CPUS reached); using its GPU only`);
			}
			// One node serves each GPU port: the first that offers it, unless the guest has a local renderer.
			const vk = gpu && o.gpuVk && !local.vk;
			const gl = gpu && o.gpuGl && !local.gl;
			local.vk ||= vk;
			local.gl ||= gl;
			if (gpu && o.gpuSmi && !smi && addCommand) {
				smi = true;
				addCommand("nvidia-smi", nvidiaSmi(node)).then(
					() => log(`[host] nvidia-smi: kwnode ${o.name}'s, read-only`),
					(e) => log(`[host] nvidia-smi: ${(e as Error).message}`));
			}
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

/**
 * The guest's `nvidia-smi` (a host command, commands.ts): the node's own,
 * through its relay (node/smi-relay.mjs, which allows only the flags that
 * query). Its output and exit status are the node's run's.
 */
function nvidiaSmi(node: KwNode): HostCommand {
	return async (c) => {
		const s = await node.openStream("smi");
		const enc = new TextEncoder();
		const parts = c.args.map((a) => enc.encode(a));
		const head = new Uint8Array(4 + parts.reduce((n, p) => n + 4 + p.length, 0));
		const dv = new DataView(head.buffer);
		dv.setUint32(0, parts.length, true);
		let o = 4;
		for (const p of parts) {
			dv.setUint32(o, p.length, true);
			head.set(p, o + 4);
			o += 4 + p.length;
		}
		const w = s.writable.getWriter();
		await w.write(head);
		// The guest process gone (Ctrl-C on -l): the half-close stops the node's run.
		const onAbort = () => void w.close().catch(() => {});
		c.signal.addEventListener("abort", onAbort, { once: true });
		const out = c.stdout.getWriter(), err = c.stderr.getWriter();
		let buf = new Uint8Array(0);
		let status = 1;
		try {
			for await (const chunk of s.readable as unknown as AsyncIterable<Uint8Array>) {
				const all = new Uint8Array(buf.length + chunk.length);
				all.set(buf);
				all.set(chunk, buf.length);
				let p = 0;
				while (all.length - p >= 5) {
					const len = new DataView(all.buffer, all.byteOffset + p + 1, 4).getUint32(0, true);
					if (all.length - p < 5 + len) break;
					const type = all[p]!, data = all.slice(p + 5, p + 5 + len);
					if (type === 1) await out.write(data);
					else if (type === 2) await err.write(data);
					else if (type === 3 && len === 4) status = new DataView(data.buffer).getInt32(0, true);
					p += 5 + len;
				}
				buf = all.slice(p);
			}
		} finally {
			c.signal.removeEventListener("abort", onAbort);
			out.releaseLock();
			err.releaseLock();
			s.close();
		}
		return { exitCode: status & 255 };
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
		let node: KwNode;
		try {
			node = await KwNode.connect(url, { client: "unkernel" });
		} catch (e) {
			log(`[host] kwnode ${redact(url)}: ${(e as Error).message}`);
			continue;
		}
		const rtt = await node.ping();
		log(describeNode(node, rtt));
		const o = node.offer;
		const cores = Math.min(o.cores, asked ?? o.cores, MAX_CPUS - next);
		if (cores < 1) {
			if (!o.cores) log(`[host] kwnode ${o.name}: no cores free (other guests lease them)`);
			node.close();
			continue;
		}
		try {
			// The memory: this many cores' share of what is free, page-aligned.
			await node.lease({ cores, ramBytes: Math.floor(o.ramBytes * cores / o.cores / 4096) * 4096 });
		} catch (e) {
			log(`[host] kwnode ${o.name}: ${(e as Error).message}`);
			node.close();
			continue;
		}
		const quantumMs = Math.max(20, Math.ceil(rtt * 4));
		log(`[host] kwnode ${o.name}: CPUs ${next}-${next + cores - 1} are its cores (isolated: taskset or numactl puts work there; ${quantumMs} ms ticks)`);
		out.push({ url, node, first: next, cores, quantumMs });
		next += cores;
	}
	return out;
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
