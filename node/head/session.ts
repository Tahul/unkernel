// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// One client's connection to the head (node/head/README.md, Protocol): the
// hello (the token compared in constant time, within 10 s, in a message of
// at most 64 KiB), then requests (JSON text, answered by id) and stdin
// (binary). Limits per client: 64 requests in flight, 256 waits. The
// session is its program registry's Client; its close() tells the
// registry the client went. Single-threaded.

import { createHash, timingSafeEqual } from "node:crypto";
import { HEAD_EOF, HEAD_STDIN, KWHEAD_VERSION } from "../../js/core/kwhead.ts";
import type { HeadNode } from "./nodes.ts";
import { place, refusal, summary, type Weights } from "./place.ts";
import type { Client, Registry } from "./registry.ts";
import { cwd, env, offset, placeRequest, startRequest, strings } from "./requests.ts";
import type { ServerSocket, ServerSocketEvents } from "./ws.ts";

const HELLO_MS = 10_000;
/** The largest message before the hello, and after it. */
const HELLO_MAX = 64 << 10, MESSAGE_MAX = 16 << 20;
export const MAX_IN_FLIGHT = 64, MAX_WAITS = 256;

/** What sessions share: the head's name, token, nodes and registry. */
export interface SessionContext {
	name: string;
	token: string;
	links: readonly HeadNode[];
	registry: Registry;
	weights: Weights;
	log: (msg: string) => void;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export function named(links: readonly HeadNode[], name: string): HeadNode {
	const l = links.find((l) => l.config.name === name);
	if (!l) throw new Error(`no node named ${name}`);
	return l;
}

/** The session of the socket `ws`. */
export function session(ctx: SessionContext, ws: ServerSocket): ServerSocketEvents {
	const { links, registry, weights } = ctx;
	const tokenDigest = digest(ctx.token);
	let who: string | undefined;
	let inFlight = 0, waits = 0;
	const client: Client = {
		send: (m) => ws.send(m),
		get buffered() {
			return ws.buffered;
		},
		get closed() {
			return ws.closed;
		},
	};
	ws.maxMessage = HELLO_MAX;
	const hello = setTimeout(() => ws.close(1008), HELLO_MS);
	const answer = (id: unknown, m: object) => ws.send(JSON.stringify({ id, ...m }));

	const handle = async (m: Record<string, unknown>): Promise<object> => {
		switch (m.op) {
			case "nodes":
				return { nodes: links.map((l) => l.info) };
			case "ps":
				return { programs: registry.list() };
			case "start": {
				const req = startRequest(m);
				if (req.node !== undefined) return { program: await registry.start(named(links, req.node), req, client, who!, m.attach === true) };
				const placement = await place(links, req.argv, req.cwd, req.env, req.place ?? {}, weights, true);
				if (!placement.node) {
					if (placement.local) return { local: placement.local, placement };
					throw new Error(refusal(req.argv, placement));
				}
				return { program: await registry.start(named(links, placement.node), req, client, who!, m.attach === true, summary(placement)), placement };
			}
			case "place": {
				const argv = m.argv === undefined ? undefined : strings(m.argv, "argv");
				return { placement: await place(links, argv, cwd(m.cwd), env(m.env), placeRequest(m.place), weights) };
			}
			case "detach":
				registry.detach(m.program, client);
				return {};
			case "signal":
				registry.signal(m.program, m.signo);
				return {};
			case "hangup":
				registry.hangup(m.program);
				return {};
			case "resize":
				registry.resize(m.program, m.cols, m.rows);
				return {};
			default:
				throw new Error(`unknown op ${JSON.stringify(m.op)}`);
		}
	};

	const request = (m: Record<string, unknown>) => {
		if (m.op === "attach") {
			try {
				registry.attach(m.program, client, offset(m.since), (r) => answer(m.id, r));
			} catch (e) {
				answer(m.id, { error: (e as Error).message });
			}
			return;
		}
		if (m.op === "wait") {
			if (waits >= MAX_WAITS) return answer(m.id, { error: `more than ${MAX_WAITS} waits` });
			let w;
			try {
				w = registry.wait(m.program, client);
			} catch (e) {
				return answer(m.id, { error: (e as Error).message });
			}
			waits++;
			void w.then((program) => {
				waits--;
				answer(m.id, { program });
			});
			return;
		}
		if (inFlight >= MAX_IN_FLIGHT) return answer(m.id, { error: `more than ${MAX_IN_FLIGHT} requests in flight` });
		inFlight++;
		handle(m).then((r) => answer(m.id, r), (e) => answer(m.id, { error: (e as Error).message })).finally(() => inFlight--);
	};

	const greet = (m: Record<string, unknown>) => {
		clearTimeout(hello);
		const given = digest(typeof m.token === "string" ? m.token : "");
		if (m.op !== "hello" || !timingSafeEqual(given, tokenDigest)) {
			ctx.log(`${ws.remote}: refused (token)`);
			ws.send(JSON.stringify({ error: "bad token" }));
			return ws.close(1008);
		}
		if (m.version !== KWHEAD_VERSION) {
			ws.send(JSON.stringify({ error: `version ${KWHEAD_VERSION} only` }));
			return ws.close(1008);
		}
		// The name goes into logs and the registry: one printable line.
		const name = typeof m.client === "string" ? m.client.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 200) : "?";
		who = `${name} (${ws.remote})`;
		ws.maxMessage = MESSAGE_MAX;
		ws.send(JSON.stringify({ op: "hello", version: KWHEAD_VERSION, name: ctx.name }));
	};

	return {
		message(msg) {
			if (typeof msg !== "string") {
				if (!who || msg.length < 5) return;
				const id = new DataView(msg.buffer, msg.byteOffset + 1, 4).getUint32(0, true);
				if (msg[0] === HEAD_STDIN) registry.stdin(id, client, msg.slice(5));
				else if (msg[0] === HEAD_EOF) registry.stdin(id, client, null);
				return;
			}
			let m: Record<string, unknown>;
			try {
				m = JSON.parse(msg) as Record<string, unknown>;
			} catch {
				return ws.close(1007);
			}
			if (typeof m !== "object" || m === null) return ws.close(1007);
			if (!who) return greet(m);
			request(m);
		},
		close() {
			clearTimeout(hello);
			if (who) registry.gone(client);
		},
	};
}
