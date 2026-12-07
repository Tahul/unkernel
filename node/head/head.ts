// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A head: its nodes, its registry and its endpoint (an HTTP server that
// accepts WebSocket upgrades from the allowed origins, a session each).
// kwhead.ts runs one from kwhead.toml; tests run one with stand-in nodes.
// close() stops it cleanly: no new connections, the registry saved, the
// clients told (1001); the caller then stops its nodes.

import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { HeadConfig } from "./config.ts";
import type { HeadNode } from "./nodes.ts";
import { place, refusal, summary } from "./place.ts";
import { Registry, type Placer, type Timing } from "./registry.ts";
import { named, session } from "./session.ts";
import { acceptWebSocket, type ServerSocket } from "./ws.ts";

export interface Head {
	/** Listens on `host:port` (port 0: any); the address. */
	listen(port: number, host: string): Promise<AddressInfo>;
	close(): Promise<void>;
}

/** A head over `links` (started and stopped by the caller). */
export function createHead(config: Pick<HeadConfig, "name" | "token" | "allowOrigins" | "state" | "ring" | "weights">, links: readonly HeadNode[], log: (msg: string) => void, timing?: Timing): Head {
	/** A supervised program's next run: on its node if it named one, else placed (after finding out whether the node it was lost on is still up). */
	const placer: Placer = async (spec, lost) => {
		if (spec.node !== undefined) return { link: named(links, spec.node) };
		if (lost) await links.find((l) => l.config.name === lost)?.recheck();
		const p = await place(links, spec.argv, spec.cwd, spec.env, spec.place ?? {}, config.weights, true);
		if (!p.node) throw new Error(p.local ? `${p.local} is an aarch64 program: it runs in the guest` : refusal(spec.argv, p));
		return { link: named(links, p.node), placed: summary(p) };
	};
	const registry = new Registry(config.state, config.ring, log, placer, timing);
	registry.load();
	const ctx = { name: config.name, token: config.token, links, registry, weights: config.weights, log };
	const sockets = new Set<ServerSocket>();
	const server = createServer((_, res) => {
		res.writeHead(426, { "content-type": "text/plain" }).end("kwhead: a WebSocket endpoint (node/head/README.md)\n");
	});
	server.on("upgrade", (req, socket: Socket, rest) => {
		const origin = req.headers.origin;
		if (origin && !config.allowOrigins.includes("*") && !config.allowOrigins.includes(origin)) {
			log(`${socket.remoteAddress}: refused (origin ${origin.slice(0, 200)})`);
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		acceptWebSocket(req, socket, rest, (ws) => {
			sockets.add(ws);
			const s = session(ctx, ws);
			return {
				message: s.message,
				close() {
					sockets.delete(ws);
					s.close();
				},
			};
		});
	});
	return {
		listen: (port, host) => new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => {
				server.off("error", reject);
				resolve(server.address() as AddressInfo);
			});
		}),
		async close() {
			const closed = new Promise((r) => server.close(r));
			registry.close();
			for (const ws of sockets) ws.close(1001);
			server.closeAllConnections();
			await closed;
		},
	};
}
