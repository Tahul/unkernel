// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The resource machines (Settings, Machine; the saved node= setting,
// config.ts): kwnodes (node/README.md) that rent their cores, memory and GPU
// to the guest through the SDK's createKernel({ nodes }).
// - the setting: one machine per line, "URL [CORES] [gpu]" (parseNodes(),
//   formatNodes()), each URL with its token (ws(s)://host:port/#token=…);
// - before the boot (boot.ts), probeNodes() reads every machine's offer at
//   once, each on a connection of its own closed at once, while the kernel
//   downloads; routeNodes() then keeps the machines that answered (one that
//   does not would hold the SDK's start for its connect timeout) and routes
//   guest Vulkan and GL: the first ticked machine that offers each renders
//   it, else this browser does. Decided before the boot fixes kw.gl=1 and
//   the virtio-gpu device, so before the guest's first Vulkan or GL use;
// - tokens: only nodeHost() of a URL is ever shown, and redactTokens()
//   cleans what an error may say. The Settings rows edit the token in a
//   field of its own (splitNodeUrl(), joinNodeUrl()), masked.
// Nothing here holds state; probeNodes() takes the SDK's connect so tests
// can give theirs (web/test/nodes.test.ts).

/** A resource machine as the node= setting keeps it: its URL, cores ("": all it has free) and whether to use its GPU. */
export interface NodeEntry { url: string; cores: string; gpu: boolean }

/** A machine as this load hands it to the SDK (createKernel's nodes): cores undefined: all it has free. */
export interface NodeUse { url: string; cores?: number; gpu: boolean }

/** node=: one machine per line, "URL [CORES] [gpu]". */
export function parseNodes(v: string): NodeEntry[] {
	return v.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
		const [url = "", ...rest] = l.split(/\s+/);
		return { url, cores: rest.find((t) => /^\d+$/.test(t)) ?? "", gpu: rest.includes("gpu") };
	});
}

/** The node= value of these machines (empty URLs dropped). */
export function formatNodes(list: readonly NodeEntry[]): string {
	return list.filter((n) => n.url.trim()).map((n) => [n.url.trim(), ...(/^\d+$/.test(n.cores.trim()) ? [n.cores.trim()] : []), ...(n.gpu ? ["gpu"] : [])].join(" ")).join("\n");
}

/** A kwnode URL as shown: its host (the token stays out of sight). */
export function nodeHost(url: string): string {
	try {
		return new URL(url).host || redactTokens(url);
	} catch {
		return redactTokens(url);
	}
}

/** `s` with every kwnode token in it (a URL's #token=, a token= parameter) replaced by "…". */
export function redactTokens(s: string): string {
	return s.replace(/([#?&]token=)[^\s&#)"']*/g, "$1…");
}

/** A kwnode URL as Settings edits it: the URL without its token, and the token. */
export function splitNodeUrl(url: string): { url: string; token: string } {
	const m = /^(.*?)#(?:.*&)?token=([^&]*)(?:&.*)?$/.exec(url);
	return m ? { url: m[1]!, token: decodeURIComponent(m[2]!) } : { url, token: "" };
}

/** The kwnode URL of a Settings row: `url` with `token` as its #token= (the URL's own fragment replaced). */
export function joinNodeUrl(url: string, token: string): string {
	const base = url.replace(/#.*$/, "");
	return token ? `${base}#token=${encodeURIComponent(token)}` : base;
}

/** Why the page cannot use this kwnode URL, or null. */
export function nodeBlocker(url: string, pageProtocol = location.protocol): string | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return "not a URL";
	}
	if (u.protocol !== "ws:" && u.protocol !== "wss:") return "not a ws:// or wss:// URL";
	if (u.protocol === "ws:" && pageProtocol === "https:") return "plain ws:// from an https page, which browsers block as mixed content (put TLS in front of the node: wss://)";
	return null;
}

/** What a probe needs of a node's offer (the SDK's KwNodeOffer). */
export interface NodeOffer { name: string; gpuVk: boolean; gpuGl: boolean }

/** The SDK's KwNode.connect, as probeNodes() uses it. */
export type NodeConnect = (url: string, opts: { client: string; timeout: number }) => Promise<{ offer: NodeOffer; close(): void }>;

/** A machine as the probe found it: its offer, or why it could not be read (no token in it). */
export type NodeFound = { url: string; offer: NodeOffer } | { url: string; error: string };

/**
 * How long a machine has to answer (connection, token, offer). The kernel
 * downloads meanwhile; a machine that does not answer in time is left out
 * of this boot. A handshake takes 30-90 ms over Tailscale; this is what a
 * host that never answers (gone from the network) holds the boot.
 */
export const PROBE_MS = 3000;

/** Each machine's offer, read at once on connections closed at once (see the top). Never rejects. */
export function probeNodes(nodes: readonly NodeUse[], connect: NodeConnect, timeout = PROBE_MS): Promise<NodeFound[]> {
	return Promise.all(nodes.map(async ({ url }): Promise<NodeFound> => {
		try {
			const node = await connect(url, { client: "unkernel page (offer)", timeout });
			node.close();
			const { name, gpuVk, gpuGl } = node.offer;
			return { url, offer: { name, gpuVk, gpuGl } };
		} catch (e) {
			return { url, error: redactTokens((e as Error)?.message ?? String(e)) };
		}
	}));
}

/** routeNodes(): the machines this boot uses and who renders guest Vulkan and GL. */
export interface NodeRouting {
	/** The machines that answered, in order. */
	nodes: NodeUse[];
	/** Why a machine is left out, one line each (host: why). */
	whys: string[];
	/** The machine (its name) that renders guest Vulkan, or null: this browser, if it can. */
	vkNode: string | null;
	/** The machine that renders guest GL (the vtest link, no virtio-gpu device), or null. */
	glNode: string | null;
}

/**
 * The machines this boot uses (those that answered the probe) and the
 * renderers: the first ticked machine whose offer has Vulkan (GL) renders
 * the guest's Vulkan (GL), where the guest wants it (`want`: on, and a
 * distro with the driver; this browser's WebGPU or WebGL2 does not matter).
 * The SDK makes the same choice (the first ticked node offering each, when
 * the page starts no renderer of that kind).
 */
export function routeNodes(nodes: readonly NodeUse[], found: readonly NodeFound[], want: { vk: boolean; gl: boolean }): NodeRouting {
	const out: NodeRouting = { nodes: [], whys: [], vkNode: null, glNode: null };
	for (const n of nodes) {
		const f = found.find((x) => x.url === n.url);
		if (!f || "error" in f) {
			out.whys.push(`${nodeHost(n.url)}: ${f ? f.error : "not probed"}`);
			continue;
		}
		out.nodes.push(n);
		if (!n.gpu) continue;
		if (want.vk && !out.vkNode && f.offer.gpuVk) out.vkNode = f.offer.name;
		if (want.gl && !out.glNode && f.offer.gpuGl) out.glNode = f.offer.name;
	}
	return out;
}

/** A resource machine's volume as Settings lists it (probeVolumes()). */
export interface NodeVolumeRow { node: string; url: string; name: string; mode: "shared" | "block"; size: number; path: string; holder: string }

/** The volumes of the machines that answer (each on a connection of its own, closed at once); a machine that does not is left out. */
export async function probeVolumes(nodes: readonly { url: string }[], connect: (url: string, opts: { client: string; timeout: number }) => Promise<{
	offer: { name: string; volumes: boolean }; volumes(): Promise<{ name: string; mode: "shared" | "block"; size: number; path: string; holder: string }[]>; close(): void;
}>, timeout = PROBE_MS): Promise<NodeVolumeRow[]> {
	const lists = await Promise.all(nodes.map(async ({ url }) => {
		try {
			const n = await connect(url, { client: "unkernel page (volumes)", timeout });
			try {
				return n.offer.volumes ? (await n.volumes()).map((v) => ({ node: n.offer.name, url, name: v.name, mode: v.mode, size: v.size, path: v.path, holder: v.holder })) : [];
			} finally {
				n.close();
			}
		} catch {
			return [];
		}
	}));
	return lists.flat();
}
