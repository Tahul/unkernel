// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A head on loopback with stand-in nodes that run programs on this
// machine, through the SDK's client (js/core/kwhead.ts): the hello and its
// refusals, start, stdio, attach and replay, limits per client, a restart
// of the head, a clean stop.

import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KwHead, type KwHeadProgram } from "../../../js/core/kwhead.ts";
import { createHead } from "../head.ts";
import { DEFAULT_WEIGHTS } from "../place.ts";
import type { Timing } from "../registry.ts";
import { MAX_IN_FLIGHT, MAX_WAITS } from "../session.ts";
import { FakeNode, localExec, measured } from "./fake-node.ts";

const TOKEN = "0123456789abcdef-test";
const TIMING: Timing = { backoffMs: 40, backoffMaxMs: 160, stableMs: 300, resumeMs: 30 };
const dir = mkdtempSync(join(tmpdir(), "kwhead-head-"));
let heads = 0;
const env = { PATH: "/usr/bin:/bin" };

async function start(o: { nodes?: FakeNode[]; state?: string } = {}) {
	const nodes = o.nodes ?? [new FakeNode("a", { handler: (r) => void localExec(r) })];
	for (const n of nodes) measured(n, 0);
	const logs: string[] = [];
	const state = o.state ?? join(dir, `state-${++heads}.json`);
	const head = createHead({ name: "test", token: TOKEN, allowOrigins: ["https://ok.example"], state, ring: 1 << 20, weights: DEFAULT_WEIGHTS }, nodes, (m) => logs.push(m), TIMING);
	const a = await head.listen(0, "127.0.0.1");
	const url = `ws://127.0.0.1:${a.port}/#token=${TOKEN}`;
	return { head, nodes, logs, state, port: a.port, url, client: () => KwHead.connect(url, { client: "test" }) };
}

/** An upgrade by hand: the status line, and the socket. */
function upgrade(port: number, headers: Record<string, string> = {}): Promise<{ status: number; socket: import("node:net").Socket | undefined }> {
	return new Promise((resolve, reject) => {
		const req = request({ port, host: "127.0.0.1", headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13", ...headers } });
		req.on("upgrade", (res, socket) => resolve({ status: res.statusCode!, socket }));
		req.on("response", (res) => resolve({ status: res.statusCode!, socket: undefined }));
		req.on("error", reject);
		req.end();
	});
}

/** A masked client frame. */
function frame(op: number, payload: Buffer): Buffer {
	const n = payload.length;
	const h = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : Buffer.alloc(10);
	if (n >= 126) {
		h[0] = 0x80 | op;
		h[1] = 0x80 | 127;
		h.writeBigUInt64BE(BigInt(n), 2);
	}
	return Buffer.concat([h, Buffer.alloc(4), payload]);
}

const output = () => {
	let text = "";
	let done!: (r: KwHeadProgram | Error) => void;
	const ended = new Promise<KwHeadProgram | Error>((r) => (done = r));
	return { io: { output: (_: 1 | 2, d: Uint8Array) => void (text += new TextDecoder().decode(d)), done: (r: KwHeadProgram | Error) => done(r) }, text: () => text, ended };
};

test("hello: a bad token, another version, an origin not allowed, a large first message, are refused", async () => {
	const h = await start();
	try {
		await assert.rejects(KwHead.connect(h.url.replace(TOKEN, "wrong-token-0000000")), /kwhead: bad token/);
		assert.ok(h.logs.some((l) => /refused \(token\)/.test(l)));
		assert.equal((await upgrade(h.port, { origin: "https://evil.example" })).status, 403);
		const ok = await upgrade(h.port, { origin: "https://ok.example" });
		assert.equal(ok.status, 101);
		ok.socket!.destroy();
		// Another version.
		const v = await upgrade(h.port);
		const answer = new Promise<string>((r) => v.socket!.once("data", (b: Buffer) => r(b.subarray(2).toString())));
		v.socket!.write(frame(1, Buffer.from(JSON.stringify({ op: "hello", version: 99, token: TOKEN }))));
		assert.match(await answer, /version 1 only/);
		v.socket!.destroy();
		// Before the hello a message may not be large: the socket closes without reading it.
		const big = await upgrade(h.port);
		big.socket!.on("error", () => {});
		const closed = new Promise((r) => big.socket!.once("close", r));
		big.socket!.write(frame(2, Buffer.alloc(1 << 20)));
		await closed;
	} finally {
		await h.head.close();
	}
});

test("start: placed, stdio both ways, exit status, ps", async () => {
	const h = await start();
	const k = await h.client();
	try {
		const o = output();
		const r = await k.start({ argv: ["sh", "-c", "echo hi; cat; exit 3"], env, cwd: "/" }, o.io);
		assert.equal(r.placement!.node, "a");
		assert.match(r.program!.placed!, /^a \d/);
		k.stdin(r.program!.id, new TextEncoder().encode("echoed\n"));
		k.eof(r.program!.id);
		const end = (await o.ended) as KwHeadProgram;
		assert.deepEqual([end.state, end.code], ["exited", 3]);
		assert.equal(o.text(), "hi\nechoed\n");
		assert.equal((await k.ps()).find((p) => p.id === r.program!.id)!.output, 10);
		await assert.rejects(k.start({ argv: ["sh"], env, cwd: "relative" }), /cwd: an absolute path/);
		await assert.rejects(k.start({ argv: ["no-such-cmd-kwhead"], env, cwd: "/" }), /no node can run no-such-cmd-kwhead: a: no no-such-cmd-kwhead there/);
		await assert.rejects(k.start({ argv: ["sh"], env, cwd: "/", node: "zz" }), /no node named zz/);
	} finally {
		k.close();
		await h.head.close();
	}
});

test("attach: a detached program's kept output, then live; detach; wait", async () => {
	const h = await start();
	const k = await h.client();
	try {
		const r = await k.start({ argv: ["sh", "-c", "echo one; read x; echo two"], env, cwd: "/", detach: true, stdin: true });
		const id = r.program!.id;
		const other = await h.client();
		const waited = other.wait(id);
		await new Promise((r) => setTimeout(r, 100));
		const o = output();
		const at = await k.attach(id, o.io);
		assert.deepEqual([at.from, at.dropped], [0, 0]);
		await k.detach(id);
		const o2 = output();
		await k.attach(id, o2.io, 2);
		k.stdin(id, new TextEncoder().encode("go\n"));
		const end = (await o2.ended) as KwHeadProgram;
		assert.equal(end.state, "exited");
		assert.equal(o.text(), "one\n");
		assert.equal(o2.text(), "e\ntwo\n");
		assert.equal((await waited).code, 0);
		other.close();
	} finally {
		k.close();
		await h.head.close();
	}
});

test("an owner's connection closing hangs its program up", async () => {
	const h = await start();
	const k = await h.client();
	const r = await k.start({ argv: ["sleep", "30"], env, cwd: "/" }, output().io);
	k.close();
	const w = await h.client();
	try {
		const end = await w.wait(r.program!.id);
		assert.deepEqual([end.state, end.code], ["killed", 1]);
	} finally {
		w.close();
		await h.head.close();
	}
});

test("limits per client: waits, requests in flight", async () => {
	const slow = new FakeNode("slow");
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const exec = slow.exec.bind(slow);
	slow.exec = async (request) => {
		await gate;
		return exec(request);
	};
	const h = await start({ nodes: [new FakeNode("a", { handler: (r) => void localExec(r) }), slow] });
	const k = await h.client();
	try {
		const r = await k.start({ argv: ["sleep", "30"], env, cwd: "/", node: "a", detach: true });
		const waits = Array.from({ length: MAX_WAITS }, () => k.wait(r.program!.id));
		await assert.rejects(k.wait(r.program!.id), new RegExp(`more than ${MAX_WAITS} waits`));
		const starts = Array.from({ length: MAX_IN_FLIGHT }, () => k.start({ argv: ["x"], env, cwd: "/", node: "slow", detach: true }).catch(() => {}));
		await assert.rejects(k.ps(), new RegExp(`more than ${MAX_IN_FLIGHT} requests in flight`));
		// Another client has its own.
		const other = await h.client();
		assert.ok(Array.isArray(await other.ps()));
		other.close();
		release();
		await Promise.all(starts);
		assert.ok(Array.isArray(await k.ps()));
		await k.signal(r.program!.id, 9);
		assert.equal((await Promise.all(waits)).length, MAX_WAITS);
		for (const run of slow.runs) run.exit(0);
	} finally {
		k.close();
		await h.head.close();
	}
});

test("a head restart: a supervised program runs again, the others are lost; a clean stop closes clients", async () => {
	const a = new FakeNode("a", { handler: (r) => void localExec(r) });
	const first = await start({ nodes: [a] });
	const k = await first.client();
	const sup = await k.start({ argv: ["sh", "-c", "echo run; exec sleep 30"], env, cwd: "/", restart: "always" });
	const plain = await k.start({ argv: ["sleep", "30"], env, cwd: "/", detach: true });
	const down = new Promise<void>((r) => {
		const poll = setInterval(() => k.closed && (clearInterval(poll), r()), 5);
	});
	await first.head.close();
	await down;
	a.lose();
	const b = new FakeNode("b", { handler: (r) => void localExec(r) });
	const second = await start({ nodes: [b], state: first.state });
	const k2 = await second.client();
	try {
		const ps = await k2.ps();
		assert.equal(ps.find((p) => p.id === plain.program!.id)!.state, "lost");
		assert.equal(ps.find((p) => p.id === sup.program!.id)!.state, "restarting");
		await b.opened(1);
		const o = output();
		await new Promise((r) => setTimeout(r, 100));
		await k2.attach(sup.program!.id, o.io);
		const now = (await k2.ps()).find((p) => p.id === sup.program!.id)!;
		assert.deepEqual([now.state, now.node, now.restarts], ["running", "b", 1]);
		assert.match(o.text(), /run\n$/);
		await k2.hangup(sup.program!.id);
	} finally {
		k2.close();
		await second.head.close();
		b.lose();
	}
});
