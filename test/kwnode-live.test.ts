// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The SDK's kwnode side against a real kwnode on loopback (zig-out/bin/
// kwnode; Linux): leases joined from other connections, the swap disk
// (packed and plain), a guest TCP connection as a SERVICE stream with its
// back-pressure, kwrun's exit statuses, signals, stdin and directory, and
// the end of a lease. kwrun needs a node that runs programs (root,
// bubblewrap, kwuser and /kw, as test/kwnode.test.ts's EXEC test);
// skipped elsewhere. The unit side: test/kwnode-sdk.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KwNode } from "../js/core/kwnode.ts";
import { leaseOf, leaseRemoteCores } from "../js/core/kwnode/cores.ts";
import { ServiceNode, serviceConnection } from "../js/core/kwnode/service.ts";
import { NodeSwapDisk } from "../js/core/kwnode/swap.ts";
import { kwrunCommand } from "../js/core/kwnode/commands/kwrun.ts";
import type { HostCommandContext, HostCommandResult } from "../js/core/commands.ts";

const kwnodeBin = join(resolve(process.env.KW_ZIG_OUT ?? "zig-out"), "bin", "kwnode");
const dir = mkdtempSync(join(tmpdir(), "kwnode-live-"));
const TOKEN = "s3cret-live";
const skip = (process.platform !== "linux" && "kwnode runs on Linux") || (!existsSync(kwnodeBin) && `no ${kwnodeBin} (zig build first)`);
const execSkip = skip || (process.getuid?.() !== 0 && "not root") || (!existsSync("/usr/bin/bwrap") && "no bubblewrap") || (!existsSync("/kw") && "no /kw") ||
	(spawnSync("id", ["-u", "kwuser"]).status !== 0 && "no kwuser");

async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	return port;
}

async function startNode(extra = "", env: Record<string, string> = {}): Promise<{ proc: ChildProcess; url: string }> {
	const port = await freePort();
	const cfg = join(dir, `node-${port}.toml`);
	writeFileSync(cfg, `cores = 2\nram = "1G"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\n${extra}`);
	const proc = spawn(kwnodeBin, ["--config", cfg], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
	let log = "";
	proc.stderr!.on("data", (b: Buffer) => (log += b.toString()));
	const deadline = Date.now() + 10000;
	while (!log.includes("listening on")) {
		if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`kwnode did not start:\n${log}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	return { proc, url: `ws://127.0.0.1:${port}/#token=${TOKEN}` };
}

test("leases: remote cores leased, joined by other connections, ended with the leasing one", { skip, timeout: 60_000 }, async () => {
	const n = await startNode();
	try {
		const logs: string[] = [];
		const [r] = await leaseRemoteCores([n.url], 1, 2, (m) => logs.push(m));
		assert.ok(r, logs.join("\n"));
		assert.equal(r.first, 1);
		assert.equal(r.cores, 2);
		assert.ok(!logs.join("\n").includes(TOKEN), "no token in the log");
		const lease = leaseOf(r);
		assert.ok(lease.swapBytes > 0);
		const core = await KwNode.connect(n.url, { client: "core 1" });
		await core.join(lease, 1);
		// A second guest finds no cores free.
		const other = await KwNode.connect(n.url);
		assert.equal(other.offer.cores, 0);
		other.close();
		// The lease ends with the leasing connection: the joined one is closed by the node.
		r.node.close();
		for (let i = 0; ; i++) {
			if (await core.ping().then(() => false, () => true)) break;
			assert.ok(i < 100, "the joined connection outlived its lease");
			await new Promise((t) => setTimeout(t, 20));
		}
		const again = await KwNode.connect(n.url);
		assert.equal(again.offer.cores, 2);
		again.close();
	} finally {
		n.proc.kill();
	}
});

test("swap disk: pages written, packed or not, read back; discards read as zeros", { skip, timeout: 60_000 }, async () => {
	const n = await startNode();
	try {
		const [r] = await leaseRemoteCores([n.url], 1, 1, () => {});
		assert.ok(r);
		const disk = await NodeSwapDisk.join(leaseOf(r));
		assert.ok(disk.size >= 64 << 20);
		const PAGE = 4096;
		const data = new Uint8Array(64 * PAGE);
		for (let p = 0; p < 64; p++) if (p % 4) for (let i = 0; i < PAGE; i++) data[p * PAGE + i] = (p * 7 + i) & 0x3f;
		// Two views (as the block layer gives them), page-aligned: packed.
		await disk.write(1 << 20, [data.subarray(0, 10 * PAGE), data.subarray(10 * PAGE)]);
		// Unaligned: plain.
		await disk.write(3, [Uint8Array.of(1, 2, 3)]);
		const back = new Uint8Array(data.length);
		await disk.read(1 << 20, [back]);
		assert.deepEqual(back, data);
		const small = new Uint8Array(5);
		await disk.read(1, [small]);
		assert.deepEqual([...small], [0, 0, 1, 2, 3]);
		await disk.discard(1 << 20, 8 * PAGE);
		await disk.read(1 << 20, [back.subarray(0, 8 * PAGE)]);
		assert.deepEqual(back.subarray(0, 8 * PAGE), new Uint8Array(8 * PAGE));
		await assert.rejects(disk.read(disk.size, [new Uint8Array(PAGE)]), /swap I\/O failed/);
		const t = disk.traffic();
		assert.ok(t.frames.BLK_WRITEZ && t.frames.BLK_READZ && t.frames.BLK_WRITE, JSON.stringify(t.frames));
		assert.ok(t.frames.BLK_WRITEZ.sentBytes < data.length / 2, "packed");
		disk.close();
		r.node.close();
	} finally {
		n.proc.kill();
	}
});

test("services: a guest connection's 32 MiB each way arrive whole, the guest's held back by the node's socket", { skip, timeout: 60_000 }, async () => {
	// An echo service that reads slowly at first: the guest's bytes wait.
	let slow = true;
	const sockets: Socket[] = [];
	const echo = createServer((s) => {
		sockets.push(s);
		s.on("data", (b) => {
			if (!s.write(b)) s.pause();
			if (slow) {
				s.pause();
				setTimeout(() => s.resume(), 5);
			}
		});
		s.on("drain", () => s.resume());
		s.on("end", () => s.end());
	});
	await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
	let n: Awaited<ReturnType<typeof startNode>> | undefined;
	try {
		n = await startNode(`services = ["echo=tcp:127.0.0.1:${(echo.address() as AddressInfo).port}"]\n`);
		const node = await KwNode.connect(n.url);
		await node.lease();
		const total = 32 << 20, chunk = 64 << 10;
		const sent = createHash("sha256"), got = createHash("sha256");
		let received = 0, maxBuffered = 0, drains = 0;
		let resolveDone!: () => void;
		const done = new Promise<void>((r) => (resolveDone = r));
		let connected!: () => void;
		const ready = new Promise<void>((r) => (connected = r));
		let paused = false;
		const c = serviceConnection(new ServiceNode(node, n.url, () => {}), "echo", {
			onConnect: () => connected(),
			onData: (d) => {
				got.update(d);
				received += d.length;
				if (received >= total) resolveDone();
			},
			onEnd: () => {},
			onDrain: () => {
				drains++;
				paused = false;
			},
			onClose: (e) => assert.equal(e, null),
		});
		await ready;
		// As the guest's TCP: a window of 256 KiB less what is buffered.
		for (let o = 0, i = 0; o < total; o += chunk, i++) {
			while (c.buffered > (256 << 10)) {
				paused = true;
				await new Promise((r) => setTimeout(r, 1));
			}
			const b = new Uint8Array(chunk).fill(i & 255);
			b[0] = i >> 8;
			sent.update(b);
			c.write(b);
			maxBuffered = Math.max(maxBuffered, c.buffered);
			if (i === 128) slow = false;
		}
		c.end();
		await done;
		assert.equal(got.digest("hex"), sent.digest("hex"));
		assert.ok(maxBuffered < 8 << 20, `buffered at most ${maxBuffered}`);
		assert.ok(!paused);
		node.close();
		void drains;
	} finally {
		n?.proc.kill();
		for (const s of sockets) s.destroy();
		echo.close();
	}
});

/** A host command's context with the given stdin bytes; stdout and stderr collected. */
function command(args: string[], o: { stdin?: string; cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {}) {
	const out: string[] = [], err: string[] = [];
	const dec = new TextDecoder();
	const sink = (to: string[]) => new WritableStream<Uint8Array | string>({ write: (c) => void to.push(typeof c === "string" ? c : dec.decode(c)) });
	let fed = false;
	const c: HostCommandContext = {
		name: "kwrun", args, env: o.env ?? { USER: "root" }, cwd: o.cwd ?? "/", pid: 1, uid: 0, gid: 0,
		isTTY: { stdin: false, stdout: false, stderr: false }, cols: 0, rows: 0,
		stdin: new ReadableStream({
			pull: async (ctl) => {
				// The end right after the data: the node must take an EOF that comes with its request (node/src/proc.zig pump()).
				if (fed || o.stdin === undefined) return ctl.close();
				fed = true;
				ctl.enqueue(new TextEncoder().encode(o.stdin));
			},
		}, { highWaterMark: 0 }),
		stdout: sink(out), stderr: sink(err), signal: o.signal ?? new AbortController().signal,
	};
	return { c, out: () => out.join(""), err: () => err.join("") };
}

test("kwrun: status, signals, stdin, the directory under /kw, the environment kept to the allowed", { skip: execSkip, timeout: 60_000 }, async () => {
	const n = await startNode("exec = true\n");
	try {
		const node = await KwNode.connect(n.url);
		await node.lease();
		const kwrun = kwrunCommand([node]);
		const run = async (args: string[], o?: Parameters<typeof command>[1]): Promise<{ r: HostCommandResult; out: string; err: string }> => {
			const x = command(args, o);
			const r = await kwrun(x.c);
			return { r, out: x.out(), err: x.err() };
		};
		assert.equal((await run(["sh", "-c", "exit 7"])).r, 7);
		assert.deepEqual((await run(["sh", "-c", "kill -TERM $$"])).r, { signal: "TERM" });
		const cat = await run(["sh", "-c", "tr a-z A-Z; echo err >&2"], { stdin: "hello\n" });
		assert.equal(cat.out, "HELLO\n");
		assert.equal(cat.err, "err\n");
		// Outside /kw: the home, made once.
		assert.equal((await run(["pwd"], { cwd: "/root" })).out, "/kw/home/root\n");
		assert.equal((await run(["pwd"], { cwd: "/kw" })).out, "/kw\n");
		const env = await run(["sh", "-c", "echo $HOME $TERM ${SECRET:-none}"], { env: { USER: "root", TERM: "vt100", SECRET: "x" } });
		assert.equal(env.out, "/kw/home/root vt100 none\n");
		// A USER that is a path stays in /kw/home.
		assert.equal((await run(["sh", "-c", "echo $HOME"], { env: { USER: "../../etc" } })).out, "/kw/home/root\n");
		// A program the node cannot start: the node's status for it, as a shell's.
		const missing = await run(["no-such-program-kw"]);
		assert.equal(missing.r, 127, missing.err);
		// Ctrl-C: the stream closes and the node hangs the program up.
		const ac = new AbortController();
		const t0 = performance.now();
		const long = run(["sleep", "30"], { signal: ac.signal });
		await new Promise((r) => setTimeout(r, 300));
		ac.abort();
		await long;
		assert.ok(performance.now() - t0 < 5000);
		node.close();
	} finally {
		n.proc.kill();
	}
});

test("kwrun: a program costs one round trip, its request sent with the OPEN", { skip: execSkip, timeout: 60_000 }, async () => {
	const RTT = 300;
	const n = await startNode("exec = true\n", { KWNODE_NET: `rtt=${RTT}ms` });
	try {
		const node = await KwNode.connect(n.url, { net: `rtt=${RTT}ms` });
		await node.lease();
		const kwrun = kwrunCommand([node]);
		// Once in /kw (the home is made on the first run, a round trip of its own).
		await kwrun(command(["true"], { cwd: "/kw" }).c);
		const t0 = performance.now();
		assert.equal(await kwrun(command(["true"], { cwd: "/kw" }).c), 0);
		const ms = performance.now() - t0;
		// One round trip and the node's spawn, not two round trips.
		assert.ok(ms >= RTT && ms < 2 * RTT, `kwrun true: ${Math.round(ms)} ms at a ${RTT} ms round trip`);
		node.close();
	} finally {
		n.proc.kill();
	}
});
