// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A lease's swap store as the guest's disk (node/README.md, Remote
// memory), on a connection of its own that joins the lease, in the
// kernel's thread, so swap I/O never waits behind GPU stream frames.
// Requests in flight are not ordered, as the block layer's are not.

import { F_DISCARD, scatter, type BlockDevice } from "../block.ts";
import { KwNode, type KwNodeTraffic } from "../kwnode.ts";
import type { RemoteLease } from "./cores.ts";

/**
 * A lease's swap store as a disk (BlockDevice): the guest uses it as swap,
 * the cold tier of its memory (node/README.md, Remote memory). Requests
 * go over the disk's own connection, page-aligned ones packed when the
 * node takes them (OFFER bit 6). Its pages live in the node's memory only:
 * they are gone with the lease, and so are the processes whose pages were
 * swapped there.
 */
export class NodeSwapDisk implements BlockDevice {
	readonly size: number;
	readonly flags = F_DISCARD;
	/** The lease's id (KwNodeLease.id). */
	readonly lease: number;
	#node: KwNode;

	private constructor(node: KwNode, size: number, lease: number) {
		this.#node = node;
		this.size = size;
		this.lease = lease;
	}

	/** The swap disk of `lease` on a connection of its own. */
	static async join(lease: RemoteLease): Promise<NodeSwapDisk> {
		const node = await KwNode.connect(lease.url, { client: "unkernel swap" });
		try {
			await node.join(lease, 0xffff);
		} catch (e) {
			node.close();
			throw e;
		}
		return new NodeSwapDisk(node, lease.swapBytes, lease.id);
	}

	async read(off: number, views: Uint8Array[]): Promise<void> {
		scatter(views, await this.#node.blkRead(off, views.reduce((n, v) => n + v.length, 0)));
	}

	write(off: number, views: Uint8Array[]): Promise<unknown> {
		return this.#node.blkWrite(off, views);
	}

	discard(off: number, len: number): Promise<unknown> {
		return this.#node.blkDiscard(off, len);
	}

	traffic(): KwNodeTraffic {
		return this.#node.traffic();
	}

	close(): void {
		this.#node.close();
	}
}
