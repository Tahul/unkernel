// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead's connection to one kwnode (NodeLink): kept up (connected again
// every poll period while the node is away), holding a lease of no cores
// (streams need a lease), pinged and asked for STATS every poll period for
// its liveness and what it has free. An answer later than a poll period
// counts as late; `latePolls` late in a row and the node is down (a loaded
// machine answers late; a closed connection is down at once). Every
// request to the node has a deadline, so a hung node is found out. On a
// node that runs programs the probe program (probe.ts) reports the
// machine's load (info.load). Single-threaded; `info` is the head's view
// of the node, read by the placement and the `nodes` op.

import { KwNode, type KwNodeStream } from "../../js/core/kwnode.ts";
import type { KwHeadNode } from "../../js/core/kwhead.ts";
import { DeadlineError, within } from "./deadline.ts";
import { EXEC_EOF, EXEC_STDOUT, PATH, execMessage, execMessages, execRequest } from "./exec.ts";
import { Reservations } from "./place.ts";
import { Meter, PROBE } from "./probe.ts";
import { Lookups } from "./resolve.ts";

export interface NodeConfig {
	name: string;
	/** How the head reaches it, with its token. */
	url: string;
	/** What clients are given (default `url`). */
	clientUrl: string;
	labels: Record<string, string>;
}

/** What the placement and the registry use of a node (a NodeLink; a stand-in in tests). */
export interface HeadNode {
	readonly config: NodeConfig;
	readonly info: KwHeadNode;
	/** Directories made on it (mkcwd); forgotten when it connects again. */
	readonly made: Set<string>;
	/** Its command lookups (resolve.ts); forgotten when it connects again. */
	readonly lookups: Lookups;
	/** Cores the placement gave programs that its probe may not show yet. */
	readonly reserved: Reservations;
	/** A new EXEC stream (node/PROTOCOL.md, Remote execution). */
	/** An EXEC stream, `request` (node/PROTOCOL.md) sent with its OPEN. */
	exec(request: Uint8Array): Promise<KwNodeStream>;
	/** Pings it now (a program's stream ended: is the node still there?). */
	recheck(): Promise<void>;
}

export interface Liveness {
	/** Between polls, and an answer's deadline. */
	pollMs: number;
	/** Late polls in a row before an open connection counts as down. */
	latePolls: number;
}

export const LIVENESS: Liveness = { pollMs: 5000, latePolls: 3 };

export class NodeLink implements HeadNode {
	readonly config: NodeConfig;
	readonly info: KwHeadNode;
	readonly made = new Set<string>();
	readonly lookups = new Lookups();
	readonly reserved = new Reservations();
	#live: Liveness;
	#node: KwNode | null = null;
	#log: (msg: string) => void;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#stopped = false;
	#polling: Promise<void> | undefined;
	/** The connection the probe runs on. */
	#probing: KwNode | null = null;
	#late = 0;
	#traffic: { in: number; out: number; at: number } | undefined;

	constructor(config: NodeConfig, log: (msg: string) => void, live: Liveness = LIVENESS) {
		this.config = config;
		this.#log = log;
		this.#live = live;
		this.info = {
			name: config.name, url: config.clientUrl, up: false, error: "connecting", arch: "", cores: 0, coresFree: 0, ramBytes: 0, ramFree: 0, leases: 0,
			gpuVk: false, gpuGl: false, exec: false, services: false, labels: config.labels, execGpu: false,
		};
	}

	start(): void {
		void this.#connect();
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#node?.close();
		this.#node = null;
	}

	async exec(request: Uint8Array): Promise<KwNodeStream> {
		if (!this.#node) throw new Error(`kwnode ${this.config.name} is down (${this.info.error})`);
		if (!this.info.exec) throw new Error(`kwnode ${this.config.name} does not run programs`);
		return this.#node.openStream("exec", request);
	}

	recheck(): Promise<void> {
		if (!this.#node) return Promise.resolve();
		clearTimeout(this.#timer);
		return this.#polling ??= this.#poll().finally(() => (this.#polling = undefined));
	}

	async #connect(): Promise<void> {
		if (this.#stopped) return;
		const { pollMs, latePolls } = this.#live;
		let node: KwNode | undefined;
		try {
			node = await KwNode.connect(this.config.url, { client: "kwhead", timeout: pollMs * latePolls });
			await within(node.lease({ cores: 0 }), pollMs * latePolls);
			const stats = await within(node.stats(), pollMs * latePolls);
			if (this.#stopped) return node.close();
			const o = node.offer;
			Object.assign(this.info, {
				up: true, arch: o.arch, gpuVk: o.gpuVk, gpuGl: o.gpuGl, exec: o.exec, services: o.services, execGpu: o.execGpu,
				// The offer tells what is free; the leases then held, the rest.
				cores: o.cores + stats.leases.reduce((n, l) => n + l.cores, 0),
				ramBytes: o.ramBytes + stats.leases.reduce((n, l) => n + l.ram, 0),
			});
			delete this.info.error;
			// It may be another kwnode (or machine) than the last time.
			this.made.clear();
			this.lookups.clear();
			this.#node = node;
			this.#log(`kwnode ${this.config.name} (${o.arch}): up, ${this.info.cores} cores, ${Math.round(this.info.ramBytes / 2 ** 20)} MiB${o.exec ? ", exec" : ""}`);
			await this.recheck();
		} catch (e) {
			node?.close();
			this.#down((e as Error).message);
		}
	}

	async #poll(): Promise<void> {
		const node = this.#node;
		if (!node || this.#stopped) return;
		const { pollMs, latePolls } = this.#live;
		try {
			const [rtt, stats] = await within(Promise.all([node.ping(), node.stats()]), pollMs);
			if (this.#node !== node) return;
			this.#late = 0;
			const guests = stats.leases.filter((l) => l.cores || l.ram);
			const now = Date.now();
			const t = { in: 0, out: 0, at: now };
			for (const c of Object.values(stats.total)) {
				t.in += c.in_bytes;
				t.out += c.out_bytes;
			}
			const was = this.#traffic, secs = was ? (now - was.at) / 1000 : 0;
			this.info.traffic = { inBytes: t.in, outBytes: t.out, inRate: was && secs ? Math.round((t.in - was.in) / secs) : 0, outRate: was && secs ? Math.round((t.out - was.out) / secs) : 0 };
			this.#traffic = t;
			Object.assign(this.info, {
				rttMs: Math.round(rtt * 10) / 10, seen: now, leases: guests.length,
				coresFree: this.info.cores - guests.reduce((n, l) => n + l.cores, 0),
				ramFree: this.info.ramBytes - guests.reduce((n, l) => n + l.ram, 0),
			});
		} catch (e) {
			if (this.#node !== node) return;
			if (e instanceof DeadlineError && ++this.#late < latePolls) {
				this.#log(`kwnode ${this.config.name}: no answer within ${pollMs} ms (${this.#late} of ${latePolls})`);
				this.#timer = setTimeout(() => void this.recheck(), 0);
				return;
			}
			node.close();
			this.#down(e instanceof DeadlineError ? `no answer within ${latePolls} polls of ${pollMs} ms` : (e as Error).message);
			return;
		}
		if (this.info.exec && this.#probing !== node) void this.#probe(node);
		this.#timer = setTimeout(() => void this.recheck(), pollMs);
	}

	/** Runs PROBE on the node while the connection lasts; its reports go to info.load. */
	async #probe(node: KwNode): Promise<void> {
		this.#probing = node;
		let stream: KwNodeStream | undefined;
		const meter = new Meter(), text = new TextDecoder();
		try {
			stream = await node.openStream("exec", execRequest({ argv: ["sh", "-c", PROBE], env: { PATH }, cwd: "/" }));
			const w = stream.writable.getWriter();
			await w.write(execMessage(EXEC_EOF));
			for await (const m of execMessages(stream)) {
				if (m.type !== EXEC_STDOUT) continue;
				const loads = meter.feed(text.decode(m.data, { stream: true }));
				if (loads.length && this.#node === node) this.info.load = loads.at(-1);
			}
		} catch {}
		stream?.close();
		if (this.#probing === node) this.#probing = null;
		if (this.#node !== node) return;
		delete this.info.load;
		// Its end is often the node's: find out now rather than at the next poll.
		void this.recheck();
	}

	#down(why: string): void {
		const news = this.info.up || this.info.error !== why;
		this.#node = null;
		this.#late = 0;
		Object.assign(this.info, { up: false, error: why, coresFree: 0, ramFree: 0 });
		delete this.info.load;
		this.#traffic = undefined;
		if (news) this.#log(`kwnode ${this.config.name}: down: ${why}`);
		if (!this.#stopped) this.#timer = setTimeout(() => void this.#connect(), this.#live.pollMs);
	}
}
