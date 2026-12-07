// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// NodeLink against a stand-in kwnode (fake-kwnode.ts), its poll period cut
// to 100 ms: up, its STATS and probe read; a closed connection, a hung
// node, a node that never leases; connecting again.

import test from "node:test";
import assert from "node:assert/strict";
import { execRequest } from "../exec.ts";
import { NodeLink, type Liveness } from "../nodes.ts";
import { FakeKwNode } from "./fake-kwnode.ts";

const LIVE: Liveness = { pollMs: 100, latePolls: 3 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(ok: () => boolean, ms = 3000): Promise<number> {
	const t0 = performance.now();
	while (!ok()) {
		if (performance.now() - t0 > ms) throw new Error(`not within ${ms} ms`);
		await sleep(5);
	}
	return performance.now() - t0;
}

async function link(fake: FakeKwNode) {
	const logs: string[] = [];
	const l = new NodeLink({ name: "n", url: fake.url, clientUrl: "ws://client/", labels: {} }, (m) => logs.push(m), LIVE);
	l.start();
	return { l, logs };
}

test("up: the offer, STATS each poll, the probe's load", async () => {
	const fake = new FakeKwNode();
	fake.leases = [{ cores: 0, ram: 0 }, { cores: 1, ram: 2 ** 30 }];
	await fake.start();
	const { l, logs } = await link(fake);
	try {
		await until(() => l.info.up);
		assert.equal(l.info.arch, "x86_64");
		assert.equal(l.info.cores, 5, "the offer's 4 free and 1 leased");
		assert.equal(l.info.url, "ws://client/");
		await until(() => l.info.load !== undefined);
		assert.equal(l.info.coresFree, 4);
		assert.equal(l.info.leases, 1);
		assert.ok(l.info.rttMs! >= 0);
		assert.equal(l.info.load!.cpus, 4);
		assert.equal(l.info.load!.busy, 2);
		assert.equal(l.info.load!.memAvailable, 1000000 * 1024);
		assert.match(logs[0]!, /kwnode n \(x86_64\): up, 5 cores/);
	} finally {
		l.stop();
		await fake.stop();
	}
});

test("a closed connection: down at once, up again when the node is back", async () => {
	const fake = new FakeKwNode();
	await fake.start();
	const { l, logs } = await link(fake);
	try {
		await until(() => l.info.load !== undefined);
		await fake.stop();
		const ms = await until(() => !l.info.up);
		assert.ok(ms < LIVE.pollMs, `down in ${ms} ms`);
		assert.equal(l.info.load, undefined);
		assert.equal(l.info.coresFree, 0);
		await assert.rejects(l.exec(execRequest({ argv: ["true"], env: {}, cwd: "/" })), /kwnode n is down/);
		await sleep(LIVE.pollMs * 3);
		const downs = logs.filter((m) => /down/.test(m));
		assert.equal(new Set(downs).size, downs.length, "a reason is logged once");
		await fake.start(fake.port);
		await until(() => l.info.up && l.info.load !== undefined);
	} finally {
		l.stop();
		await fake.stop();
	}
});

test("a hung node: down after its late polls, its streams end; a lease never answered is retried", async () => {
	const fake = new FakeKwNode();
	await fake.start();
	const { l, logs } = await link(fake);
	try {
		await until(() => l.info.load !== undefined);
		const s = await l.exec(execRequest({ argv: ["sleep", "30"], env: {}, cwd: "/" }));
		const ended = (async () => {
			for await (const _ of s.readable as unknown as AsyncIterable<Uint8Array>);
		})();
		fake.hang = true;
		const ms = await until(() => !l.info.up);
		assert.ok(ms >= LIVE.pollMs * LIVE.latePolls - 50 && ms < LIVE.pollMs * (LIVE.latePolls + 2), `down in ${ms} ms`);
		assert.match(l.info.error!, /no answer within 3 polls of 100 ms/);
		assert.ok(logs.some((m) => /no answer within 100 ms \(1 of 3\)/.test(m)));
		await ended;
		// It answers again but never leases: each attempt gives up, and the next one comes.
		fake.hang = false;
		fake.answerLease = false;
		const before = fake.connections;
		await until(() => fake.connections >= before + 2, 3000);
		assert.equal(l.info.up, false);
		fake.answerLease = true;
		await until(() => l.info.up);
	} finally {
		l.stop();
		await fake.stop();
	}
});

test("stop: no reconnection, nothing left running", async () => {
	const fake = new FakeKwNode();
	await fake.start();
	const { l } = await link(fake);
	await until(() => l.info.up);
	l.stop();
	const n = fake.connections;
	await sleep(LIVE.pollMs * 3);
	assert.equal(fake.connections, n);
	await fake.stop();
});
