// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// createKernel's `nodes` and `head` on a guest (node/README.md): each node
// connected (or the connection that leased its cores, cores.ts), its GPU
// leased and served (gpu.ts, frames.ts), the first one's nvidia-smi as the
// guest's, /kw, the node addresses and the kw network in the guest's
// network (network.ts), the macOS nodes' apps (display.ts), and the guest's
// kwrun, kwtop, kwapp and kwmac commands (commands/); with a head, kwrun through it (head.ts). On the thread that
// called createKernel (the page's, in worker mode too): the kernel's
// worker sees only vsock packets and NetStack messages (net-services.ts).
// At the guest's exit every connection closes, and the leases with them.

import type { HostCommand } from "../commands.ts";
import type { KernelHandle, KernelInstance } from "../instance.ts";
import { KwNode } from "../kwnode.ts";
import type { Vsock } from "../vsock.ts";
import type { AppOpener } from "./app.ts";
import { kwappCommand } from "./commands/kwapp.ts";
import { kwmacCommand } from "./commands/kwmac.ts";
import { kwrunHeadCommand } from "./commands/kwrun-head.ts";
import { kwrunCommand } from "./commands/kwrun.ts";
import { kwtopCommand } from "./commands/kwtop.ts";
import { nvidiaSmi } from "./commands/smi.ts";
import type { RemoteCores } from "./cores.ts";
import { RemoteFrames } from "./frames.ts";
import { serveRemoteGpu } from "./gpu.ts";
import { nodeDisplay, type NodeDisplay, type NodeDisplayOpener } from "./display.ts";
import { nodeRtts, type HeadLink } from "./head.ts";
import { mountKw, nameNodes, NODE_ADDRESS_FIRST, serveKwNetwork, serveNode, type NamedNode } from "./network.ts";
import { nodeReport, type KwNodeReport } from "./report.ts";
import { ServiceNode } from "./service.ts";
import { attachVolumes, NotifyRelay, type VolumesOptions } from "./volumes.ts";

/**
 * A kwnode for createKernel's `nodes`: its URL, or the URL, how many of its
 * cores to use (0: none; default nodeCores, else all it offers) and whether
 * to use its GPU (default true): guest Vulkan and GL where the guest has no
 * local renderer, and its nvidia-smi as the guest's `nvidia-smi` command.
 * Its services and exec are used whatever the spec says.
 */
export type NodeSpec = string | { url: string; cores?: number; gpu?: boolean };

export const nodeUrl = (n: NodeSpec): string => (typeof n === "string" ? n : n.url);

/** What startNodes uses of the guest: its host commands, its network's services and kwtty (the instance). */
export type NodeGuest = Pick<KernelInstance, "addCommand" | "serveNet" | "exec" | "spawn" | "attachVolume">;

/**
 * createKernel's `nodes`: connects to each, leases its GPU and serves the
 * guest's GPU ports from it, and the first one's nvidia-smi as the guest's
 * `nvidia-smi`, skipping the GPU of a node whose spec says gpu: false; also
 * /kw from the first node with an "nfs" service, `kwrun`
 * on the nodes that offer exec (with `head`, through the head instead),
 * `kwapp` on those that offer exec with the GPU (shown by `onApp`; the
 * stream goes to the node directly, with a head too: the head's ring and
 * round trip are no place for video), each node's other services at an
 * address of its own (Docker), and each macOS node that shows apps handed
 * to `onNodeDisplay` (display.ts), with `kwmac` on them.
 */
function startNodes(specs: readonly NodeSpec[], vsock: Vsock | undefined, local: { vk: boolean; gl: boolean }, log: (msg: string) => void, connected: readonly RemoteCores[],
	guest: NodeGuest, head?: HeadLink, onApp?: AppOpener, volumes?: VolumesOptions | false, onNodeDisplay?: NodeDisplayOpener): { close(): void; ready: Promise<KwNode[]>; frames?: RemoteFrames } {
	const nodes: KwNode[] = [];
	const served: { close(): void }[] = [];
	let closed = false;
	let smi = false, kw = false, kwNet = false, kwrun = false, kwapp = false;
	const displays: NodeDisplay[] = [];
	const named: NamedNode[] = [];
	const serviceNodes: ServiceNode[] = [];
	let notify: NotifyRelay | undefined;
	const addCommand = (name: string, handler: HostCommand, what?: string) => guest.addCommand(name, handler).then(
		() => what && log(`[host] ${name}: ${what}`),
		(e: unknown) => log(`[host] ${name}: ${(e as Error).message}`));
	// createKernel's `head`: kwrun goes through the head, not to the nodes directly.
	if (head) {
		kwrun = true;
		addCommand("kwrun", kwrunHeadCommand(head, { spawn: (file, args, opts) => guest.spawn(file, args, opts), rtt: nodeRtts(nodes) }),
			`programs run through kwhead ${head.name} (kwrun --ps: its programs; --list: its nodes; kwtop)`);
		addCommand("kwtop", kwtopCommand(head));
	}
	// A page compositor's resolver for the remote renderer's external presents, there from the start
	// (wland offers external buffers only if it has one when it starts); frames come once a node offers them.
	const frames = !local.vk && typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder === "function" && specs.some((s) => typeof s === "string" || s.gpu !== false)
		? new RemoteFrames(log) : undefined;
	/** Uses one node; returns early once close() was called (whatever it connected is closed by then, or here). */
	const use = async (spec: NodeSpec) => {
		const url = nodeUrl(spec);
		const gpu = typeof spec === "string" || spec.gpu !== false;
		const mine = connected.find((c) => c.url === url);
		const node = mine ? mine.node : await KwNode.connect(url, { client: "unkernel" });
		if (closed) {
			// (a leasing connection is the caller's to close)
			if (!mine) node.close();
			return;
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
		const smiHere = gpu && o.gpuSmi && !smi;
		const servicesHere = o.services;
		const execHere = o.exec;
		const volumesHere = o.volumes && volumes !== false && !!volumes;
		const displayHere = o.display;
		if (!vsock || (!vk && !gl && !smiHere && !servicesHere && !execHere && !volumesHere && !displayHere)) return;
		// Streams need a lease.
		if (!node.lease_) await node.lease({ cores: 0 });
		if (closed) return;
		if (smiHere) {
			smi = true;
			addCommand("nvidia-smi", nvidiaSmi(node), `kwnode ${o.name}'s, read-only`);
		}
		// Services and renderers through a link that connects again when the node is lost.
		const sn = servicesHere || vk || gl ? new ServiceNode(node, url, log) : undefined;
		if (sn) serviceNodes.push(sn);
		let address: string | undefined;
		if (sn && servicesHere) {
			const n = serveNode(sn, guest, `10.0.2.${NODE_ADDRESS_FIRST + named.length}`);
			if (n) {
				named.push(n);
				address = n.address;
			}
			if (!kwNet) kwNet = serveKwNetwork(sn, guest, log);
		}
		if (volumesHere && volumes) {
			notify ??= new NotifyRelay(vsock, guest, log);
			// A volume mounted at /kw is the shared tree: no other node's is mounted there.
			const mounted = await attachVolumes(node, sn, url, guest, address, notify, volumes, log, () => closed);
			if (mounted.includes("/kw")) kw = true;
			if (closed) return;
		}
		// A node with volumes says where its tree goes (a volume at /kw); one from before them, its whole NFS export.
		if (sn && servicesHere && !kw && !o.volumes) {
			kw = await mountKw(sn, guest, log);
			if (closed) return;
		}
		if (execHere && !kwrun) {
			kwrun = true;
			addCommand("kwrun", kwrunCommand(nodes), `programs run natively on kwnode ${o.name} (kwrun --list: the nodes)`);
		}
		if (execHere && o.execGpu && !kwapp) {
			kwapp = true;
			addCommand("kwapp", kwappCommand(nodes, onApp), `programs run on kwnode ${o.name}'s GPU${onApp ? ", their screens in windows" : " (nothing here shows their windows)"}`);
		}
		if (displayHere) {
			const d = nodeDisplay(node, url);
			displays.push(d);
			if (displays.length === 1) addCommand("kwmac", kwmacCommand(displays), `kwnode ${o.name}'s macOS apps and simulators${onNodeDisplay ? ", in windows" : " (nothing here shows them)"}`);
			try {
				onNodeDisplay?.(d);
			} catch (e) {
				log(`[host] kwnode ${o.name}: its apps: ${(e as Error).message}`);
			}
		}
		if (vk && o.gpuFrames) frames?.attach(node);
		if (sn && (vk || gl)) served.push(serveRemoteGpu(vsock, sn, { vk, gl, log }));
	};
	const ready = (async () => {
		// One node at a time, in order (the first to offer a thing serves it); one that fails is skipped.
		for (const spec of specs) {
			if (closed) break;
			await use(spec).catch((e: unknown) => log(`[host] kwnode ${redact(nodeUrl(spec))}: ${(e as Error).message}`));
		}
		if (named.length && !closed) void nameNodes(guest, named, log);
		return nodes;
	})();
	return {
		ready,
		...(frames ? { frames } : {}),
		close() {
			closed = true;
			frames?.close();
			for (const s of served) s.close();
			for (const s of serviceNodes) s.close();
			for (const d of displays) d.session?.close();
			for (const n of nodes) n.close();
			notify?.close();
		},
	};
}

/** A node or head URL without its token (#token=...), for logs. */
export function redact(url: string): string {
	return url.replace(/#.*$/, "");
}

/** A node's log line: its offer and round trip. */
export function describeNode(node: KwNode, rttMs: number): string {
	const o = node.offer;
	return `[host] kwnode ${o.name} (${o.arch}): ${o.cores} cores, ${Math.round(o.ramBytes / 2 ** 20)} MiB, GPU ${[o.gpuVk && "Vulkan", o.gpuGl && "GL"].filter(Boolean).join(" + ") || "none"}, ${rttMs.toFixed(1)} ms round trip`;
}

/**
 * createKernel's `nodes` and `head` on a guest that booted: startNodes(),
 * `nodeStats()` and `nodeFrames` on `vm`. At the exit the connections
 * close, and with them the leases (`remotes`' too); with `keepStats` after
 * the nodes' last counters are read (at most 2 s), which nodeStats() then
 * gives.
 */
export function attachNodes(vm: KernelHandle & NodeGuest, specs: readonly NodeSpec[], vsock: Vsock | undefined, local: { vk: boolean; gl: boolean },
	log: (msg: string) => void, remotes: readonly RemoteCores[], keepStats: boolean, head?: HeadLink, onApp?: AppOpener, volumes?: VolumesOptions | false, onNodeDisplay?: NodeDisplayOpener): void {
	const nodes = startNodes(specs, vsock, local, log, remotes, vm, head, onApp, volumes, onNodeDisplay);
	let last: Promise<KwNodeReport> | undefined;
	const report = async () => nodeReport(await nodes.ready, vm.stats(), nodes.frames);
	Object.assign(vm, { nodeStats: () => last ?? report(), ...(nodes.frames ? { nodeFrames: nodes.frames } : {}) });
	void vm.exited.then(async () => {
		if (keepStats) await (last = report()).catch(() => {});
		nodes.close();
		head?.close();
		for (const r of remotes) r.node.close();
	});
}
