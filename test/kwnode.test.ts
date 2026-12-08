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
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { connect as netConnect, createServer, type AddressInfo, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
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

async function startNode(extra = "", env: Record<string, string> = {}, cores = 1, nofile?: number): Promise<{ proc: ChildProcess; port: number; log: () => string }> {
	const port = await freePort();
	const cfg = writeConfig(`node-${port}.toml`, `cores = ${cores}\nram = "256M"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\nallow_origins = ["https://ok.example"]\n${extra}`);
	// nofile: started with that soft NOFILE limit, as a service gets 1024 (Node raised this process's).
	const [file, args] = nofile === undefined ? [kwnodeBin, ["--config", cfg]]
		: ["sh", ["-c", `ulimit -Sn ${nofile} && exec "$0" --config "$1"`, kwnodeBin, cfg]];
	const proc = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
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
// A Mac with Apple Silicon: the node runs its cores on Hypervisor.framework (its default executor).
const hvf = process.platform === "darwin" && process.arch === "arm64";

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
		assert.equal(a.offer.executor, hvf ? "hvf" : "native");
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
		// A lease ends with the connection that leased it: its core and memory are free again.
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

test("a lease ends with the connection that leased, at once: a reloaded page gets the cores", { skip }, async () => {
	const n = await startNode("", {}, 2);
	try {
		const url = `ws://127.0.0.1:${n.port}/#token=${TOKEN}`;
		const page = await KwNode.connect(url, { client: "page" });
		const lease = await page.lease({ cores: 2 });
		// A browser closes a busy worker's sockets (a CPU thread's) only 2 s after the page's: these stay open.
		const joined = [await KwNode.connect(url), await KwNode.connect(url), await KwNode.connect(url)];
		await joined[0]!.join(lease, 0);
		await joined[1]!.join(lease, 1);
		await joined[2]!.join(lease, 0xffff);
		const t0 = performance.now();
		page.close();
		let ms = Infinity;
		while (performance.now() - t0 < 3000) {
			const d = await KwNode.connect(url, { client: "reloaded page" });
			const free = d.offer.cores === 2;
			d.close();
			if (free) {
				ms = performance.now() - t0;
				break;
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(ms < 500, `the cores are free ${ms.toFixed(0)} ms after the page left`);
		for (const j of joined) await assert.rejects(j.ping(), (e: KwNodeError) => e.code === 0, "the node closed the lease's other connections");
		const again = await KwNode.connect(url, { client: "reloaded page" });
		assert.equal((await again.lease({ cores: 2 })).cores, 2);
		again.close();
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
	const n = await startNode(`gpu = true\ngpu_vk = "tcp:127.0.0.1:${rport}"\ngpu_frames = "tcp:127.0.0.1:${rport}"\n`);
	try {
		const node = await KwNode.connect(`ws://127.0.0.1:${n.port}/#token=${TOKEN}`);
		assert.equal(node.offer.gpuVk, true);
		assert.equal(node.offer.gpuGl, false);
		assert.equal(node.offer.gpuFrames, true);
		await node.lease({ cores: 0 });
		const fr = await node.openStream("frames");
		await fr.writable.getWriter().write(new TextEncoder().encode("sub"));
		assert.equal(new TextDecoder().decode((await fr.readable.getReader().read()).value), "SUB");
		fr.close();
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
			// On a Mac the node's cores are the CPU (Hypervisor.framework): a
			// store-exclusive to an address outside the marked granule may
			// succeed there (the architecture leaves it to the core; kwemu and
			// QEMU fail it), so atomictest's s4 and mem[4] are the hardware's.
			const hw = (s: string) => hvf ? s.replace(/^(stxr status +\d+ \d+ \d+ )\d+( \d+ \S+ )\S+$/m, "$1?$2?") : s;
			assert.equal(hw(remote.stdout), hw(local.stdout), `${g}: output`);
			assert.match(remote.stderr, /\[remote\] node=kwnode round_trips=\d+/);
		}
	} finally {
		n.proc.kill();
	}
});

test("STATS: frames by type and direction, per lease and node-wide, and each core's work", { skip }, async () => {
	const n = await startNode("", {}, 2);
	// A client by hand (node/PROTOCOL.md): every frame it sends and gets is known here.
	const open = async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${n.port}/`);
		ws.binaryType = "arraybuffer";
		const got: Buffer[] = [];
		const waiters: ((b: Buffer) => void)[] = [];
		ws.onmessage = (e) => {
			const b = Buffer.from(e.data as ArrayBuffer);
			if (waiters.length) waiters.shift()!(b);
			else got.push(b);
		};
		await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
		const next = () => (got.length ? Promise.resolve(got.shift()!) : new Promise<Buffer>((r) => waiters.push(r)));
		const send = (type: number, ...parts: Buffer[]) => {
			const f = Buffer.concat([Buffer.from([type, 0, 0, 0]), ...parts]);
			ws.send(f);
			return f.length;
		};
		const stats = async () => {
			send(0x40);
			const r = await next();
			assert.equal(r[0], 0x41);
			assert.equal(r.readUInt32LE(4), r.length - 8);
			return JSON.parse(r.subarray(8).toString());
		};
		const token = Buffer.from(TOKEN);
		const hello = Buffer.alloc(4 + token.length);
		hello.writeUInt16LE(1, 0);
		hello.writeUInt16LE(token.length, 2);
		token.copy(hello, 4);
		send(0x01, hello);
		assert.equal((await next())[0], 0x02);
		return { ws, next, send, stats };
	};
	const u64 = (v: number) => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt(v));
		return b;
	};
	try {
		const a = await open();
		// Before any lease: allowed, and no lease shows.
		let s = await a.stats();
		assert.ok(s.uptime_ms >= 0);
		assert.deepEqual(s.leases, []);
		assert.ok(s.total.HELLO.in >= 1 && s.total.OFFER.out >= 1);
		const lease = Buffer.alloc(10);
		lease.writeUInt16LE(1, 0);
		lease.writeBigUInt64LE(64n << 20n, 2);
		a.send(0x03, lease);
		const leased = await a.next();
		assert.equal(leased[0], 0x04);
		const id = leased.readUInt32LE(4);
		let pingBytes = 0;
		for (let i = 0; i < 3; i++) {
			pingBytes += a.send(0x06, Buffer.from("ping"));
			assert.equal((await a.next())[0], 0x07);
		}
		// One RUN on core 0: `str x0, [x1]; svc #0` at 0x400000, x1 a writable page.
		const regs = Buffer.alloc(800);
		regs.writeBigUInt64LE(0x500000n, 8);
		regs.writeBigUInt64LE(0x400000n, 256); // pc
		const code = Buffer.alloc(13);
		code[0] = 2; // runs: 0 zeros, 8 bytes, then 4088 zeros
		code.writeUInt16LE(8, 3);
		code.writeUInt32LE(0xf9000020, 5);
		code.writeUInt32LE(0xd4000001, 9);
		const tail = Buffer.alloc(4);
		tail.writeUInt16LE(4088, 0);
		const counts = Buffer.alloc(8);
		counts.writeUInt32LE(2, 4);
		const runBytes = a.send(0x10, u64(0x1000), u64(0), Buffer.alloc(4), regs, counts,
			u64(0x400000), Buffer.from([5]), code, tail, u64(0x500000), Buffer.from([3, 0]));
		const ev = await a.next();
		assert.equal(ev[0], 0x11);
		assert.equal(ev.readUInt32LE(4), 1, "a syscall");
		s = await a.stats();
		assert.equal(s.leases.length, 1);
		const l = s.leases[0];
		assert.deepEqual([l.id, l.cores, l.ram, l.sessions], [id, 1, 64 << 20, 1]);
		assert.deepEqual(l.types.PING, { in: 3, in_bytes: pingBytes, out: 0, out_bytes: 0 });
		assert.deepEqual(l.types.PONG, { in: 0, in_bytes: 0, out: 3, out_bytes: pingBytes });
		assert.deepEqual(l.types.RUN, { in: 1, in_bytes: runBytes, out: 0, out_bytes: 0 });
		assert.deepEqual(l.types.EVENT, { in: 0, in_bytes: 0, out: 1, out_bytes: ev.length });
		assert.equal(l.types.STATS.in, 2);
		assert.equal(l.cores_stats.length, 1);
		const c = l.cores_stats[0];
		assert.deepEqual([c.core, c.runs, c.pages_in, c.dirty_out], [0, 1, 2, 1]);
		assert.ok(c.exec_ns > 0 && c.dirty_bytes > 0);
		assert.deepEqual(c.events, { syscall: 1, fault: 0, tick: 0, interrupt: 0, other: 0 });
		// The lease ends with its connection; the node's totals keep what it moved.
		a.ws.close();
		const b = await open();
		for (let i = 0; i < 50 && (s = await b.stats()).leases.length; i++) await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(s.leases, []);
		assert.equal(s.total.RUN.in, 1);
		assert.equal(s.total.EVENT.out, 1);
		assert.equal(s.total.PING.in, 3);
		b.ws.close();
	} finally {
		n.proc.kill();
	}
});

// A client by hand (node/PROTOCOL.md): by default a lease for no cores, then
// streams on channels from 0x100; `first` is sent instead of that LEASE
// (null: nothing) and its answer returned.
async function rawClient(port: number, first: [number, Buffer] | null = [0x03, Buffer.alloc(10)]) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
	ws.binaryType = "arraybuffer";
	const got: Buffer[] = [];
	let wake: (() => void) | null = null;
	let closed = false;
	ws.onmessage = (e) => {
		got.push(Buffer.from(e.data as ArrayBuffer));
		wake?.();
	};
	ws.onclose = () => {
		closed = true;
		wake?.();
	};
	await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
	/** The next frame on `chan` (frames on other channels wait their turn). */
	const next = async (chan: number, ms = 10000): Promise<Buffer> => {
		const deadline = Date.now() + ms;
		for (;;) {
			const i = got.findIndex((b) => b.readUInt16LE(2) === chan);
			if (i >= 0) return got.splice(i, 1)[0]!;
			if (closed) throw new Error("connection closed");
			if (Date.now() > deadline) throw new Error(`no frame on channel ${chan}`);
			await new Promise<void>((r) => {
				wake = r;
				setTimeout(r, deadline - Date.now());
			});
		}
	};
	const send = (type: number, chan: number, body: Buffer = Buffer.alloc(0)) => {
		const h = Buffer.from([type, 0, 0, 0]);
		h.writeUInt16LE(chan, 2);
		ws.send(Buffer.concat([h, body]));
	};
	const token = Buffer.from(TOKEN);
	const hello = Buffer.alloc(4 + token.length);
	hello.writeUInt16LE(1, 0);
	hello.writeUInt16LE(token.length, 2);
	token.copy(hello, 4);
	send(0x01, 0, hello);
	const offer = await next(0);
	assert.equal(offer[0], 0x02);
	let answer: Buffer | null = null;
	if (first) {
		send(first[0], 0, first[1]);
		answer = await next(0);
		if (first[0] === 0x03) assert.equal(answer[0], 0x04);
	}
	return { ws, next, send, answer, flags: offer.readUInt32LE(8) };
}

type Raw = Awaited<ReturnType<typeof rawClient>>;

/** OPEN; resolves OPENED or rejects with the ERROR's code. */
async function openRaw(c: Raw, chan: number, body: Buffer): Promise<void> {
	c.send(0x20, chan, body);
	const f = await c.next(chan);
	if (f[0] === 0x05) throw Object.assign(new Error(f.subarray(8).toString()), { code: f.readUInt16LE(4) });
	assert.equal(f[0], 0x21);
}

const msg = (type: number, payload: Buffer | string = Buffer.alloc(0)) => {
	const p = Buffer.from(payload);
	const h = Buffer.alloc(5);
	h[0] = type;
	h.writeUInt32LE(p.length, 1);
	return Buffer.concat([h, p]);
};

interface ExecResult { stdout: string; stderr: string; exit?: [number, number]; error?: string }

/** An EXEC stream: the request, then `input` (messages, or a function of the output so far), until CLOSE. */
async function execRaw(c: Raw, chan: number, req: object, input: Buffer[] | ((r: ExecResult) => Buffer[] | undefined) = []): Promise<ExecResult> {
	await openRaw(c, chan, Buffer.from([5]));
	const j = Buffer.from(JSON.stringify(req));
	const len = Buffer.alloc(4);
	len.writeUInt32LE(j.length);
	c.send(0x22, chan, Buffer.concat([len, j]));
	const r: ExecResult = { stdout: "", stderr: "" };
	const push = (bs: Buffer[] | undefined) => bs?.forEach((b) => c.send(0x22, chan, b));
	if (Array.isArray(input)) push(input);
	let rx = Buffer.alloc(0);
	for (;;) {
		const f = await c.next(chan, 20000);
		if (f[0] === 0x23) return r;
		assert.equal(f[0], 0x22, `frame 0x${f[0]!.toString(16)} on an EXEC stream`);
		rx = Buffer.concat([rx, f.subarray(4)]);
		while (rx.length >= 5 && rx.length >= 5 + rx.readUInt32LE(1)) {
			const p = rx.subarray(5, 5 + rx.readUInt32LE(1));
			if (rx[0] === 1) r.stdout += p.toString();
			else if (rx[0] === 2) r.stderr += p.toString();
			else if (rx[0] === 3) r.exit = [p[0]!, p[1]!];
			else if (rx[0] === 4) r.error = p.toString();
			rx = rx.subarray(5 + p.length);
		}
		if (typeof input === "function") push(input(r));
	}
}

test("SERVICE streams reach the allowlisted local service; others are refused", { skip }, async () => {
	const echo = createServer((s) => s.on("data", (b) => s.write(Buffer.from(b.toString().toUpperCase()))));
	await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
	const port = (echo.address() as AddressInfo).port;
	const n = await startNode(`services = ["echo=tcp:127.0.0.1:${port}", "down=tcp:127.0.0.1:1", "port=tcp:127.0.0.1:${port}-${port}"]\n`);
	try {
		const c = await rawClient(n.port);
		assert.ok(c.flags & (1 << 7), "OFFER bit 7");
		assert.equal(c.flags & (1 << 8), 0, "no exec by default");
		const name = (s: string) => {
			const b = Buffer.alloc(3 + s.length);
			b[0] = 6;
			b.writeUInt16LE(s.length, 1);
			b.write(s, 3);
			return b;
		};
		await assert.rejects(openRaw(c, 0x100, name("nope")), { code: 7 });
		await assert.rejects(openRaw(c, 0x100, name("down")), { code: 7 });
		await openRaw(c, 0x100, name("echo"));
		await openRaw(c, 0x101, name("echo"));
		c.send(0x22, 0x100, Buffer.from("nfs"));
		c.send(0x22, 0x101, Buffer.from("two"));
		assert.equal((await c.next(0x101)).subarray(4).toString(), "TWO");
		assert.equal((await c.next(0x100)).subarray(4).toString(), "NFS");
		c.send(0x23, 0x100);
		assert.equal((await c.next(0x100))[0], 0x23, "a half-close comes back as the service closes");
		await assert.rejects(openRaw(c, 0x102, name(`port:${port + 1}`)), { code: 7 }, "a port outside the range");
		await openRaw(c, 0x102, name(`port:${port}`));
		c.send(0x22, 0x102, Buffer.from("range"));
		assert.equal((await c.next(0x102)).subarray(4).toString(), "RANGE");
		c.ws.close();
	} finally {
		n.proc.kill();
		echo.close();
	}
});

test("SERVICE: a connect that hangs does not stall the session", { skip }, async () => {
	// TEST-NET-1: nothing answers, so the connect waits for its SYN to time out.
	const n = await startNode(`services = ["net=tcp:192.0.2.0/24:1-65535"]\n`);
	try {
		const c = await rawClient(n.port);
		const s = "net:192.0.2.1:80", body = Buffer.alloc(3 + s.length);
		body[0] = 6;
		body.writeUInt16LE(s.length, 1);
		body.write(s, 3);
		c.send(0x20, 0x100, body);
		const t0 = performance.now();
		c.send(0x06, 0, Buffer.from("ping"));
		assert.equal((await c.next(0))[0], 0x07, "PONG");
		assert.ok(performance.now() - t0 < 500, `PONG after ${Math.round(performance.now() - t0)} ms`);
		c.ws.close();
	} finally {
		n.proc.kill();
	}
});

test("SERVICE: a service that reads nothing does not stall the session; past 64 MiB its stream ends", { skip }, async () => {
	// Accepts and never reads: the node's socket buffers fill at once.
	const held: Socket[] = [];
	const deaf = createServer((s) => {
		s.pause();
		held.push(s);
	});
	await new Promise<void>((r) => deaf.listen(0, "127.0.0.1", r));
	const port = (deaf.address() as AddressInfo).port;
	const n = await startNode(`services = ["deaf=tcp:127.0.0.1:${port}"]\n`);
	try {
		const c = await rawClient(n.port);
		const name = Buffer.alloc(3 + 4);
		name[0] = 6;
		name.writeUInt16LE(4, 1);
		name.write("deaf", 3);
		await openRaw(c, 0x100, name);
		// 40 MiB: far more than the kernel's buffers hold, less than the node queues.
		const chunk = Buffer.alloc(64 << 10, 0x5a);
		for (let i = 0; i < 640; i++) c.send(0x22, 0x100, chunk);
		const t0 = performance.now();
		c.send(0x06, 0, Buffer.from("ping"));
		assert.equal((await c.next(0))[0], 0x07, "PONG");
		assert.ok(performance.now() - t0 < 2000, `PONG after ${Math.round(performance.now() - t0)} ms`);
		// 40 MiB more: the node gives up on the stream, not on the connection.
		for (let i = 0; i < 640; i++) c.send(0x22, 0x100, chunk);
		assert.equal((await c.next(0x100))[0], 0x23, "the stream's CLOSE");
		c.send(0x06, 0, Buffer.from("ping"));
		assert.equal((await c.next(0))[0], 0x07, "PONG");
		c.ws.close();
	} finally {
		n.proc.kill();
		for (const s of held) s.destroy();
		deaf.close();
	}
});

test("a client that sends no hello is disconnected", { skip }, async () => {
	const n = await startNode();
	try {
		const s = netConnect(n.port, "127.0.0.1");
		await new Promise((r) => s.once("connect", r));
		s.write("KWN1");
		const t0 = performance.now();
		await new Promise((r) => {
			s.once("close", r);
			setTimeout(r, 15000);
		});
		const ms = performance.now() - t0;
		assert.ok(ms > 8000 && ms < 13000, `closed after ${Math.round(ms)} ms`);
	} finally {
		n.proc.kill();
	}
});

test("a lease's core runs on one connection: its owner's or the one that joined it", { skip }, async () => {
	const n = await startNode("", {}, 2);
	try {
		const req = Buffer.alloc(10);
		req.writeUInt16LE(2, 0);
		req.writeBigUInt64LE(64n << 20n, 2);
		const owner = await rawClient(n.port, [0x03, req]);
		const id = owner.answer!.readUInt32LE(4), key = owner.answer!.readBigUInt64LE(4 + 4 + 2 + 8);
		const join = (core: number) => {
			const b = Buffer.alloc(14);
			b.writeUInt32LE(id, 0);
			b.writeBigUInt64LE(key, 4);
			b.writeUInt16LE(core, 12);
			return [0x08, b] as [number, Buffer];
		};
		const cpu1 = await rawClient(n.port, join(1));
		assert.equal(cpu1.answer![0], 0x09, "JOINED");
		// `svc #0` at 0x400000.
		const run = () => {
			const regs = Buffer.alloc(800);
			regs.writeBigUInt64LE(0x400000n, 256);
			const counts = Buffer.alloc(8);
			counts.writeUInt32LE(1, 4);
			// Runs: no zeros, 4 bytes, then 4092 zeros.
			const code = Buffer.from([2, 0, 0, 4, 0, 1, 0, 0, 0xd4, 0xfc, 0x0f, 0, 0]);
			const head = Buffer.alloc(20);
			head.writeBigUInt64LE(0x1000n, 0);
			const va = Buffer.alloc(8);
			va.writeBigUInt64LE(0x400000n);
			return Buffer.concat([head, regs, counts, va, Buffer.from([5]), code]);
		};
		owner.send(0x10, 1, run());
		const refused = await owner.next(1);
		assert.deepEqual([refused[0], refused.readUInt16LE(4)], [0x05, 6], "core 1 is the joined connection's");
		owner.send(0x10, 0, run());
		assert.equal((await owner.next(0))[0], 0x11, "core 0 runs on the owner's");
		const late = await rawClient(n.port, join(0));
		assert.deepEqual([late.answer![0], late.answer!.readUInt16LE(4)], [0x05, 6], "core 0 runs on the owner's: no JOIN");
		cpu1.send(0x10, 1, run());
		assert.equal((await cpu1.next(1))[0], 0x11);
		for (const c of [owner, cpu1, late]) c.ws.close();
	} finally {
		n.proc.kill();
	}
});

// Linux: needs root, bubblewrap, setpriv, the user kwuser and /kw (node/README.md,
// Remote execution). macOS: any user but root, and sandbox-exec (macOS nodes);
// programs run as the user that runs the test.
const darwin = process.platform === "darwin";
const execSkip = skip || (darwin
	? (process.getuid?.() === 0 && "root") || (!existsSync("/usr/bin/sandbox-exec") && "no sandbox-exec")
	: (process.getuid?.() !== 0 && "not root") || (!existsSync("/usr/bin/bwrap") && "no bubblewrap") || (!existsSync("/kw") && "no /kw") ||
		(spawnSync("id", ["-u", "kwuser"]).status !== 0 && "no kwuser"));
/** A process's open descriptors. */
const openFds = (pid: number) => darwin
	? spawnSync("lsof", ["-p", String(pid)], { encoding: "utf8" }).stdout.trim().split("\n").filter((l) => /^\S+\s+\d+\s+\S+\s+\d+/.test(l)).length
	: spawnSync("ls", [`/proc/${pid}/fd`], { encoding: "utf8" }).stdout.trim().split("\n").length;

test("EXEC: the request and stdin sent right behind the OPEN, before OPENED", { skip: execSkip }, async () => {
	const n = await startNode("exec = true\n");
	try {
		const c = await rawClient(n.port);
		const req = Buffer.from(JSON.stringify({ argv: ["/bin/cat"], env: {}, cwd: "/kw" }));
		const len = Buffer.alloc(4);
		len.writeUInt32LE(req.length);
		// One burst: OPEN, the request, stdin, EOF; nothing awaited in between.
		c.send(0x20, 0x100, Buffer.from([5]));
		c.send(0x22, 0x100, Buffer.concat([len, req, msg(1, "early\n"), msg(2)]));
		assert.equal((await c.next(0x100))[0], 0x21, "OPENED");
		let out = "", exit: number[] | undefined;
		while (!exit) {
			const f = await c.next(0x100);
			if (f[0] !== 0x22) continue;
			const m = f.subarray(4);
			if (m[0] === 1) out += m.subarray(5).toString();
			else if (m[0] === 3) exit = [m[5]!, m[6]!];
		}
		assert.deepEqual([out, exit], ["early\n", [0, 0]]);
		c.ws.close();
	} finally {
		n.proc.kill();
	}
});

test("EXEC refused unless the node enables it", { skip }, async () => {
	const n = await startNode();
	try {
		const c = await rawClient(n.port);
		await assert.rejects(openRaw(c, 0x100, Buffer.from([5])), { code: 7 });
		c.ws.close();
	} finally {
		n.proc.kill();
	}
});

test("EXEC: output, exit status, stdin, env, signals, a pty, the sandbox, teardown", { skip: execSkip }, async () => {
	const n = await startNode("exec = true\n", {}, 1, 1024);
	try {
		const c = await rawClient(n.port);
		assert.ok(c.flags & (1 << 8), "OFFER bit 8");
		assert.equal(c.flags & (1 << 7), 0, "no services");
		let ch = 0x100;
		const run = (req: object, input?: Parameters<typeof execRaw>[3]) => execRaw(c, ch++, req, input);

		assert.deepEqual(await run({ argv: ["echo", "hello", "world"], env: { PATH: "/usr/bin:/bin" } }), { stdout: "hello world\n", stderr: "", exit: [0, 0] });
		const err = await run({ argv: ["/bin/sh", "-c", "echo out; echo err >&2; exit 3"] });
		assert.deepEqual([err.stdout, err.stderr, err.exit], ["out\n", "err\n", [0, 3]]);
		const missing = await run({ argv: ["/nonexistent"] });
		assert.equal(missing.exit![0], 0);
		assert.notEqual(missing.exit![1], 0);
		assert.match(missing.stderr, /nonexistent/);
		// The environment as given, and PWD (macOS: also the user's HOME, USER, PATH and the like).
		const env = (await run({ argv: ["/usr/bin/env"], env: { FOO: "bar baz", KW_X: "1", ...(darwin && { HOME: "/kw/home/user", PATH: "/usr/bin:/bin" }) } })).stdout;
		if (darwin) {
			const home = realpathSync(homedir());
			for (const l of ["FOO=bar baz", "KW_X=1", `PWD=${home}`, `HOME=${home}`, `USER=${process.env.USER}`]) assert.ok(env.split("\n").includes(l), `${l} in\n${env}`);
			assert.match(env, /^PATH=\/usr\/bin:\/bin:\/opt\/homebrew\/bin:/m, "the request's PATH, then macOS's directories it lacks");
		} else assert.equal(env, "FOO=bar baz\nKW_X=1\nPWD=/kw\n");
		// stdin, in pieces, then EOF; more than a pipe holds.
		const big = "x".repeat(300_000);
		const cat = await run({ argv: ["/bin/cat"] }, [msg(1, "abc "), msg(1, big), msg(2)]);
		assert.equal(cat.stdout, `abc ${big}`);
		assert.deepEqual(cat.exit, [0, 0]);
		// A signal to the process group: the shell and its child.
		let sent = false;
		const sig = await run({ argv: ["/bin/sh", "-c", "echo ready; sleep 30"] }, (r) => {
			if (sent || !r.stdout.includes("ready")) return;
			sent = true;
			return [msg(3, Buffer.from([15]))];
		});
		assert.deepEqual(sig.exit, [1, 15]);
		const trapped = await run({ argv: ["/bin/sh", "-c", "trap 'echo got INT; exit 9' INT; echo ready; sleep 30 & wait"] }, (r) => (r.stdout === "ready\n" ? [msg(3, Buffer.from([2]))] : undefined));
		assert.deepEqual([trapped.stdout, trapped.exit], ["ready\ngot INT\n", [0, 9]]);
		if (darwin) {
			// The sandbox: this user, in its home; writes only where the profile allows.
			const shared = "/Users/Shared";
			const sb = await run({ argv: ["/bin/sh", "-c", `id -un; pwd; touch "$HOME/.kwnode-test" && rm "$HOME/.kwnode-test" && echo home; touch "$TMPDIR/kwnode-test" && rm "$TMPDIR/kwnode-test" && echo tmp; touch ${shared}/kwnode-test 2>/dev/null || echo denied; mkdir "$HOME/Library/LaunchAgents/kwnode-test" 2>/dev/null || echo agents`], cwd: "/root" });
			assert.deepEqual(sb.stdout.trim().split("\n"), [process.env.USER, realpathSync(homedir()), "home", "tmp", "denied", "agents"]);
		} else {
			// The sandbox: kwuser, cwd in /kw, its own PIDs and /tmp, no /root or /home, / read-only.
			const sb = await run({ argv: ["/bin/sh", "-c", "id -un; pwd; echo $$; ls /tmp | wc -l; ls /root /home 2>&1 | wc -l; touch /usr/x 2>/dev/null || echo ro; ulimit -Sn"], cwd: "/root" });
			const [who, pwd, pid, tmp, hidden, ro, nofile] = sb.stdout.trim().split("\n");
			assert.deepEqual([who, pwd, ro], ["kwuser", "/kw", "ro"]);
			assert.ok(Number(pid) < 10, `pid ${pid} in its own namespace`);
			assert.equal(tmp, "0");
			assert.equal(hidden, "2", "/root and /home do not exist");
			assert.equal(nofile, "1024", "the soft NOFILE limit kwnode started with, not its raised one");
			const limits = readFileSync(`/proc/${n.proc.pid}/limits`, "utf8").match(/Max open files\s+(\d+)\s+(\d+)/)!;
			assert.equal(limits[1], limits[2], "kwnode's own soft NOFILE limit is its hard one");
			// The guest's environment reaches the program alone, not bwrap or
			// setpriv, which run as root (LD_PRELOAD there would be root here): the
			// dynamic loader of /bin/true alone reports its statistics.
			const ld = await run({ argv: ["/bin/true"], env: { LD_DEBUG: "statistics" } });
			assert.equal(ld.stderr.split("total startup time in dynamic loader").length - 1, 1, ld.stderr);
			// No capability, no way to get one.
			const caps = (await run({ argv: ["/bin/sh", "-c", "grep -E '^(Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs):' /proc/self/status"] })).stdout;
			for (const k of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) assert.match(caps, new RegExp(`^${k}:\\s+0+$`, "m"), caps);
			assert.match(caps, /^NoNewPrivs:\s+1$/m);
		}
		// A pty: its size, a resize, the line discipline's echo, EOF as ^D.
		let resized = false;
		// (bubblewrap shows the terminal as /dev/console; macOS as /dev/ttysN.)
		const tty = await run({ argv: ["/bin/sh", "-c", "test -t 0 && test -t 1 && echo tty; stty size; read x; stty size; cat"], tty: true, cols: 100, rows: 30 }, (r) => {
			if (resized || !r.stdout.includes("30 100")) return;
			resized = true;
			return [msg(4, Buffer.from([120, 0, 40, 0])), msg(1, "go\n"), msg(1, "typed\n"), msg(2)];
		});
		assert.match(tty.stdout, /^tty\r\n30 100\r\n/);
		assert.match(tty.stdout, /40 120\r\n/);
		assert.equal(tty.stdout.split("typed\r\n").length, 3, "echoed by the pty, then by cat");
		assert.deepEqual([tty.stderr, tty.exit], ["", [0, 0]]);
		// ^C through the pty is SIGINT for its foreground process group.
		const ctrlc = await run({ argv: ["/bin/sh", "-c", "echo ready; sleep 30"], tty: true }, (r) => (r.stdout === "ready\r\n" ? [msg(1, "\x03")] : undefined));
		assert.deepEqual(ctrlc.exit, [1, 2]);
		// Bad requests are answered with an error.
		assert.match((await run({ argv: [] })).error!, /bad request/);
		// The connection's end hangs its processes up; one that ignores SIGHUP is killed 5 s later.
		const tag = `kwnode-test-${process.pid}-${Date.now()}`;
		const ch2 = ch++;
		const c2 = await rawClient(n.port);
		await openRaw(c2, ch2, Buffer.from([5]));
		const j = Buffer.from(JSON.stringify({ argv: ["/bin/sh", "-c", "trap '' HUP; echo ready; sleep 60", tag] }));
		const len = Buffer.alloc(4);
		len.writeUInt32LE(j.length);
		c2.send(0x22, ch2, Buffer.concat([len, j]));
		await c2.next(ch2);
		const alive = () => spawnSync("pgrep", ["-f", tag]).status === 0;
		assert.ok(alive());
		c2.ws.close();
		await new Promise((r) => setTimeout(r, 2000));
		assert.ok(alive(), "SIGHUP ignored: still running before 5 s");
		let gone = false;
		for (let i = 0; i < 80 && !gone; i++) {
			await new Promise((r) => setTimeout(r, 100));
			gone = !alive();
		}
		assert.ok(gone, "killed after 5 s");
		// No descriptor leaked across all of that.
		const before = openFds(n.proc.pid!);
		for (let i = 0; i < 5; i++) await run({ argv: ["/bin/true"], tty: i % 2 === 1 });
		assert.equal(openFds(n.proc.pid!), before);
		c.ws.close();
	} finally {
		n.proc.kill();
	}
});
