// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's GPU ports served from a kwnode's renderers (node/README.md,
// Remote GPU): each guest Vulkan (vsock port 1018, vk.ts) and virgl (1019,
// gl.ts) connection becomes a stream to the node's renderer, byte for byte:
// the guest's ICD and vtest bridge do not know the renderer is remote.
// Half-closes pass through both ways, writes wait for the node's socket
// (pipeTo); both ends are closed when both directions are done or either
// is reset. On the thread that holds the vsock and the node. Streams come
// from a ServiceNode, so a renderer whose node was lost serves the guest's
// next connection once the node is back.

import type { ServiceNode } from "./service.ts";
import { GL_FORWARDER, GL_PORT } from "../gl.ts";
import { guestRun } from "../mounts.ts";
import { VK_PORT } from "../vk.ts";
import type { Vsock, VsockConnection, VsockListener } from "../vsock.ts";

/** Serves the guest's GPU ports from `node`'s renderers until close(). */
export function serveRemoteGpu(vsock: Vsock, node: ServiceNode, opts: { vk: boolean; gl: boolean; log?: (msg: string) => void }): { close(): void } {
	const log = opts.log ?? ((m: string) => console.error(m));
	const listeners: VsockListener[] = [];
	const conns = new Set<VsockConnection>();
	const pipe = (kind: "vk" | "gl") => (conn: VsockConnection) => {
		conns.add(conn);
		node.gpu(kind).then(async (s) => {
			// Half-closes pass through both ways; done when both directions are.
			const up = conn.readable.pipeTo(s.writable).catch(() => {});
			const down = s.readable.pipeTo(conn.writable as WritableStream<Uint8Array>).catch(() => {});
			await Promise.race([Promise.all([up, down]), conn.closed.then((how) => how === "reset" ? undefined : new Promise(() => {}))]);
			s.close();
			conn.close();
		}, (e) => {
			// A lost node is logged once (ServiceNode); a refusal by a live one is the renderer's.
			if (!/unreachable|closed|cannot connect/.test((e as Error).message)) log(`[host] kwnode ${kind}: ${(e as Error).message}`);
			conn.reset();
		}).finally(() => conns.delete(conn));
	};
	const { vk, gl } = opts;
	if (vk) {
		listeners.push(vsock.listen(VK_PORT, pipe("vk")));
		log(`[host] vk: the renderer of kwnode ${node.name}, on vsock port ${VK_PORT}`);
	}
	if (gl) {
		listeners.push(vsock.listen(GL_PORT, pipe("gl")));
		log(`[host] gl: the vtest renderer of kwnode ${node.name}, on vsock port ${GL_PORT}`);
		void guestRun(vsock, GL_FORWARDER[0]!, [...GL_FORWARDER.slice(1), "bridge", "--link", `vsock:2:${GL_PORT}`, "--daemon"], 60000)
			.then((r) => {
				if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${r.exitCode}`);
			})
			.catch((e) => log(`[host] gl: cannot start the guest's forwarder: ${(e as Error).message}`));
	}
	return {
		close() {
			for (const l of listeners) l.close();
			for (const c of conns) c.reset();
		},
	};
}
