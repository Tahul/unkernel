// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// createKernel's `head` (node/head/README.md): the nodes a kwhead keeps
// become the guest's nodes (leased directly, as createKernel's `nodes`),
// and the guest's kwrun and kwtop go through the head
// (commands/kwrun-head.ts, commands/kwtop.ts). The link connects again
// after the connection dropped, at its next use; one connection at a time,
// on the thread that holds the nodes.

import { KwHead, type KwHeadNode } from "../kwhead.ts";
import type { KwNode } from "../kwnode.ts";
import { redact } from "./nodes.ts";

/** A head for the guest: connected at kwrun's first use, and again once the connection dropped. */
export interface HeadLink {
	name: string;
	/** The node URLs of the nodes that were up. */
	nodes: string[];
	connection(): Promise<KwHead>;
	close(): void;
}

/** Reads the nodes of the head at `url` (and closes that connection); undefined (with a log line) if it cannot be reached. */
export async function connectHead(url: string, log: (msg: string) => void): Promise<HeadLink | undefined> {
	const open = () => KwHead.connect(url, { client: "unkernel" });
	let head: KwHead | undefined;
	let nodes: KwHeadNode[];
	try {
		head = await open();
		nodes = await head.nodes();
	} catch (e) {
		log(`[host] kwhead ${redact(url)}: ${(e as Error).message}`);
		return undefined;
	} finally {
		// None is left open if the boot fails.
		head?.close();
	}
	const up = nodes.filter((n) => n.up);
	log(`[host] kwhead ${head.name}: ${up.length} of ${nodes.length} nodes up${up.length ? ` (${up.map((n) => n.name).join(", ")})` : ""}`);
	let current: Promise<KwHead> | undefined;
	let closed = false;
	return {
		name: head.name,
		nodes: up.map((n) => n.url),
		async connection() {
			if (closed) throw new Error("the guest's head connection is closed");
			const seen = current;
			const h = await seen?.catch(() => null);
			if (h && !h.closed) return h;
			// One connection for callers at once: the first to find it gone opens the next.
			if (current === seen) current = open();
			const fresh = await current!;
			// Closed meanwhile: this one is not kept either.
			if (closed) fresh.close();
			return fresh;
		},
		close() {
			closed = true;
			void current?.then((h) => h.close(), () => {});
		},
	};
}

/** The guest's round trips to the nodes, ms by name (kwrun --place): a ping each (1 s at most), kept 10 s. */
export function nodeRtts(nodes: readonly KwNode[]): () => Promise<Record<string, number>> {
	let kept: { at: number; rtt: Promise<Record<string, number>> } | undefined;
	return () => {
		if (kept && performance.now() - kept.at < 10_000) return kept.rtt;
		const rtt = Promise.all(nodes.map(async (n) => {
			let t: ReturnType<typeof setTimeout> | undefined;
			const ms = await Promise.race([n.ping(), new Promise<undefined>((r) => (t = setTimeout(() => r(undefined), 1000)))]).catch(() => undefined).finally(() => clearTimeout(t));
			return [n.offer.name, ms === undefined ? undefined : Math.round(ms * 10) / 10] as const;
		})).then((r) => Object.fromEntries(r.filter(([, ms]) => ms !== undefined)) as Record<string, number>);
		kept = { at: performance.now(), rtt };
		return rtt;
	};
}
