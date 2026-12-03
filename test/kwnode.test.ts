// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwnode (node/) on loopback, without a kernel: its config checks, the
// handshake, the lease, GPU streams to a stand-in renderer (an echo
// server), simulated network delay, and the harness's guests on a remote
// core against the same guests run locally.
//
//   zig build kwnode-test        (or: node --test test/kwnode.test.ts after zig build)
// KW_ZIG_OUT names the zig-out prefix (default zig-out).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { connect as netConnect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KwNode, KwNodeError } from "../js/core/kwnode.ts";

const out = resolve(process.env.KW_ZIG_OUT ?? "zig-out");
const kwnodeBin = join(out, "bin", "kwnode");
const harness = join(out, "bin", "kwemu-harness");
const guests = join(out, "guest", "a64");
const dir = mkdtempSync(join(tmpdir(), "kwnode-test-"));
const TOKEN = "s3cret";

function writeConfig(name: string, body: string): string {
	const p = join(dir, name);
	writeFileSync(p, body);
	return p;
}

async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	return port;
}

async function startNode(extra = "", env: Record<string, string> = {}, cores = 1): Promise<{ proc: ChildProcess; port: number; log: () => string }> {
	const port = await freePort();
	const cfg = writeConfig(`node-${port}.toml`, `cores = ${cores}\nram = "256M"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\nallow_origins = ["https://ok.example"]\n${extra}`);
	const proc = spawn(kwnodeBin, ["--config", cfg], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
	let log = "";
	proc.stderr!.on("data", (b: Buffer) => (log += b.toString()));
	const deadline = Date.now() + 10000;
	while (!log.includes("listening on")) {
		if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`kwnode did not start:\n${log}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	return { proc, port, log: () => log };
}

const skip = !existsSync(kwnodeBin) && `no ${kwnodeBin} (zig build first)`;

test("config: refuses what the file or the machine cannot give", { skip }, () => {
	const run = (body: string) => spawnSync(kwnodeBin, ["--config", writeConfig(`c${Math.random()}.toml`, body), "--check"], { encoding: "utf8" });
	assert.equal(run(`cores = 1\nram = "64M"\ntoken = "x"\n`).status, 0);
	const unknown = run(`cores = 1\nrma = "1G"\ntoken = "x"\n`);
	assert.equal(unknown.status, 2);
	assert.match(unknown.stderr, /:2: unknown key/);
	assert.match(run(`cores = 4096\ntoken = "x"\n`).stderr, /cores must be 1-32/);
	assert.match(run(`cores = 1\nram = "1000T"\ntoken = "x"\n`).stderr, /but this machine has/);
	assert.match(run(`cores = 1\n`).stderr, /token is empty/);
});

test("handshake, offer, ping, leases shared between guests", { skip }, async () => {
	const n = await startNode("", {}, 2);
	const MiB = 2 ** 20;
	try {
		const url = `ws://127.0.0.1:${n.port}/#token=${TOKEN}`;
		await assert.rejects(KwNode.connect(`ws://127.0.0.1:${n.port}/#token=wrong`), (e: KwNodeError) => e.code === 2);
		const a = await KwNode.connect(url, { client: "test-a" });
		assert.equal(a.offer.cores, 2);
		assert.equal(a.offer.ramBytes, 256 * MiB);
		assert.equal(a.offer.gpuVk, false);
		assert.equal(a.offer.executor, "native");
		assert.ok((await a.ping()) < 1000);
		await assert.rejects(a.lease({ cores: 3 }), (e: KwNodeError) => e.code === 4);
		const la = await a.lease({ cores: 1, ramBytes: 64 * MiB });
		assert.equal(la.cores, 1);
		// A second guest is offered what is left, and leases it.
		const b = await KwNode.connect(url, { client: "test-b" });
		assert.equal(b.offer.cores, 1);
		assert.equal(b.offer.ramBytes, 192 * MiB);
		await assert.rejects(b.lease({ cores: 1, ramBytes: 256 * MiB }), (e: KwNodeError) => e.code === 3);
		const lb = await b.lease({ cores: 1, ramBytes: 64 * MiB });
		assert.notEqual(lb.id, la.id);
		// A join names its own lease: id and key.
		const j = await KwNode.connect(url, { client: "test-a CPU" });
		await j.join(la, 0);
		const k = await KwNode.connect(url, { client: "test-b CPU" });
		await assert.rejects(k.join({ id: la.id, key: lb.key }, 0), (e: KwNodeError) => e.code === 6);
		await k.join(lb, 0);
		// No cores free: a third guest gets the GPU alone, and nothing without a lease.
		const c = await KwNode.connect(url, { client: "test-c" });
		assert.equal(c.offer.cores, 0);
		await assert.rejects(c.lease({ cores: 1 }), (e: KwNodeError) => e.code === 3);
		await assert.rejects(c.openStream("vk"), (e: KwNodeError) => e.code === 6);
		await c.lease({ cores: 0 });
		// A lease ends with its last connection: its core and memory are free again.
		a.close();
		j.close();
		let freed = false;
		for (let i = 0; i < 50 && !freed; i++) {
			await new Promise((r) => setTimeout(r, 20));
			const d = await KwNode.connect(url, { client: "test-d" });
			freed = d.offer.cores === 1 && d.offer.ramBytes === 192 * MiB;
			d.close();
		}
		assert.ok(freed, "the first guest's core and memory are free once it leaves");
		for (const x of [b, k, c]) x.close();
	} finally {
		n.proc.kill();
	}
});

test("browsers: only allowed origins", { skip }, async () => {
	const n = await startNode();
	try {
		// fetch() refuses Upgrade headers: the request by hand, the status line back.
		const req = (origin: string) => new Promise<number>((resolve, reject) => {
			const s = netConnect(n.port, "127.0.0.1", () => s.write(`GET / HTTP/1.1\r\nHost: x\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
			s.once("data", (b) => {
				resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(b.toString())?.[1]));
				s.destroy();
			});
			s.once("error", reject);
		});
		assert.equal(await req("https://evil.example"), 403);
		assert.equal(await req("https://ok.example"), 101);
	} finally {
		n.proc.kill();
	}
});

test("GPU streams reach the node's renderer and come back", { skip }, async () => {
	// A stand-in renderer: echoes every byte, upper-cased; "frame" is answered with 1 MiB at once, as a present's readback.
	const renderer = createServer((s) => s.on("data", (b) => s.write(b.toString() === "frame" ? Buffer.alloc(1 << 20, 0x66) : Buffer.from(b.toString().toUpperCase()))));
	await new Promise<void>((r) => renderer.listen(0, "127.0.0.1", r));
	const rport = (renderer.address() as AddressInfo).port;
	const n = await startNode(`gpu = true\ngpu_vk = "tcp:127.0.0.1:${rport}"\n`);
	try {
		const node = await KwNode.connect(`ws://127.0.0.1:${n.port}/#token=${TOKEN}`);
		assert.equal(node.offer.gpuVk, true);
		assert.equal(node.offer.gpuGl, false);
		await node.lease({ cores: 0 });
		await assert.rejects(node.openStream("gl"), (e: KwNodeError) => e.code === 7);
		const s = await node.openStream("vk");
		const w = s.writable.getWriter();
		const r = s.readable.getReader();
		const big = "x".repeat(200_000);
		await w.write(new TextEncoder().encode(`hello ${big}`));
		let got = "";
		while (got.length < 6 + big.length) got += new TextDecoder().decode((await r.read()).value);
		assert.equal(got, `HELLO ${big.toUpperCase()}`);
		// A reply comes back whole while the renderer waits for the next request (no byte held back).
		await w.write(new TextEncoder().encode("frame"));
		let bytes = 0;
		const deadline = Date.now() + 10000;
		while (bytes < 1 << 20 && Date.now() < deadline) {
			const c = await Promise.race([r.read(), new Promise<null>((res) => setTimeout(() => res(null), deadline - Date.now()))]);
			if (!c || c.done) break;
			bytes += c.value!.length;
		}
		assert.equal(bytes, 1 << 20, "the whole reply arrives");
		s.close();
		node.close();
	} finally {
		n.proc.kill();
		renderer.close();
	}
});

test("KWNODE_NET: the simulated round trip shows in a ping", { skip }, async () => {
	const n = await startNode("", { KWNODE_NET: "rtt=60ms" });
	try {
		const node = await KwNode.connect(`ws://127.0.0.1:${n.port}/#token=${TOKEN}`, { net: "rtt=60ms" });
		const ms = await node.ping();
		assert.ok(ms >= 55 && ms < 1000, `ping took ${ms} ms`);
		node.close();
	} finally {
		n.proc.kill();
	}
});

test("remote core: the harness's guests give the same output as local runs", { skip: skip || (!existsSync(join(guests, "hello.elf")) && "no guests") }, async () => {
	const n = await startNode();
	try {
		const cases: [string, string[]][] = [
			["hello", ["a", "b"]], ["inttest", []], ["atomictest", []], ["lsetest", []], ["simdfptest", []],
			["kbench", ["mem"]], ["bench", ["200000", "1", "20"]],
		];
		for (const [g, args] of cases) {
			const elf = join(guests, `${g}.elf`);
			const local = spawnSync(harness, [elf, ...args], { encoding: "utf8" });
			const remote = spawnSync(harness, ["--stats", "--remote", `127.0.0.1:${n.port}`, "--token", TOKEN, elf, ...args], { encoding: "utf8" });
			assert.equal(remote.status, local.status, `${g}: exit status (${remote.stderr})`);
			assert.equal(remote.stdout, local.stdout, `${g}: output`);
			assert.match(remote.stderr, /\[remote\] node=kwnode round_trips=\d+/);
		}
	} finally {
		n.proc.kill();
	}
});
