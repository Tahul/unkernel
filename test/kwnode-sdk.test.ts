// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The SDK's kwnode side without a node (js/core/kwnode.ts, js/core/kwnode/,
// js/core/net-services.ts): page and swap encodings, record parsing, the
// commands' option parsing and where their programs run, the services'
// routing and back-pressure across threads, and KwNode's streams, timers
// and leases against a fake WebSocket (test/kwnode-fake.ts). A real node:
// test/kwnode-live.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { KwNode, WS_HIGH_WATER, packPages, parseNet, unpackPages } from "../js/core/kwnode.ts";
import { ByteQueue } from "../js/core/kwnode/bytes.ts";
import { leaseRemoteCores } from "../js/core/kwnode/cores.ts";
import { EXEC_EXIT, EXEC_STDERR, EXEC_STDOUT, execMessage, readExec } from "../js/core/kwnode/exec.ts";
import { ENC_RAW, ENC_RLE, ENC_XOR_RLE, ENC_ZERO, FrameBuilder, PAGE, decodePage } from "../js/core/kwnode/pages.ts";
import { ServiceNode, serviceConnection } from "../js/core/kwnode/service.ts";
import { connectHead } from "../js/core/kwnode/head.ts";
import { execPlace, signalNumber, signalResult } from "../js/core/kwnode/commands/common.ts";
import { kwrunCommand, parseKwrun } from "../js/core/kwnode/commands/kwrun.ts";
import { parseKwapp } from "../js/core/kwnode/commands/kwapp.ts";
import { parseKwrunHead } from "../js/core/kwnode/commands/kwrun-head.ts";
import { kwtop } from "../js/core/kwnode/commands/kwtop.ts";
import { BUFFERED_REPORT, NetServiceOwner, NetServiceWorker, type NetServiceDown, type NetServiceUp } from "../js/core/net-services.ts";
import type { HostCommandContext } from "../js/core/commands.ts";
import type { NetConnection, NetConnectionEvents } from "../js/core/net.ts";
import { FakeSocket, T, chanOf, fakeNode, frame, install, restore } from "./kwnode-fake.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

// --- pages ------------------------------------------------------------------------

function encode(p: Uint8Array): Uint8Array {
	const f = new FrameBuilder();
	f.page(p);
	return f.view().slice();
}

test("pages: zero, runs and raw round-trip; runs never exceed raw", () => {
	const zero = new Uint8Array(PAGE);
	assert.deepEqual([...encode(zero)], [ENC_ZERO]);
	const sparse = new Uint8Array(PAGE);
	sparse[5] = 1;
	sparse[4000] = 2;
	sparse[4095] = 3;
	const dense = Uint8Array.from({ length: PAGE }, (_, i) => (i * 31 + 1) & 255 || 7);
	for (const p of [sparse, dense]) {
		const e = encode(p);
		assert.ok(e.length <= PAGE + 1);
		const out = new Uint8Array(PAGE).fill(9);
		assert.equal(decodePage(e, 0, out), e.length);
		assert.deepEqual(out, p);
	}
	assert.equal(encode(sparse)[0], ENC_RLE);
	assert.equal(encode(dense)[0], ENC_RAW);
});

test("pages: XOR runs apply to the receiver's copy; malformed pages throw", () => {
	const base = Uint8Array.from({ length: PAGE }, (_, i) => i & 255);
	// 2 bytes at 10 flipped: zeros 10, n 2, then the XOR bytes; then the rest zeros.
	const f = Uint8Array.from([ENC_XOR_RLE, 10, 0, 2, 0, 0xff, 0x0f, (PAGE - 12) & 255, (PAGE - 12) >> 8, 0, 0]);
	const out = base.slice();
	assert.equal(decodePage(f, 0, out), f.length);
	assert.equal(out[10], 10 ^ 0xff);
	assert.equal(out[11], 11 ^ 0x0f);
	assert.equal(out[12], 12);
	assert.throws(() => decodePage(Uint8Array.from([9]), 0, out), /encoding/);
	assert.throws(() => decodePage(Uint8Array.from([ENC_RLE, 0, 0, 0xff, 0xff]), 0, out), /runs/);
	assert.throws(() => decodePage(Uint8Array.from([ENC_RLE, 1, 0]), 0, out), /runs/);
	assert.throws(() => decodePage(Uint8Array.from([ENC_RAW, 1, 2]), 0, out), /raw/);
});

// --- swap packing -----------------------------------------------------------------

test("swap packing: zero pages cost a bit, text deflates, noise is stored", async () => {
	const join = (parts: Uint8Array[]) => {
		const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let o = 0;
		for (const p of parts) (b.set(p, o), (o += p.length));
		return b;
	};
	const n = 20;
	const text = new Uint8Array(n * PAGE);
	for (let p = 0; p < n; p++) if (p % 3) for (let i = 0; i < PAGE; i++) text[p * PAGE + i] = 97 + ((i + p) % 26);
	const z = join(await packPages(text));
	assert.equal(z[3], 1, "deflate");
	assert.ok(z.length < text.length / 10);
	assert.deepEqual(await unpackPages(z, text.length), text);
	const noise = Uint8Array.from({ length: 4 * PAGE }, () => (Math.random() * 256) | 0);
	const s = join(await packPages(noise));
	assert.equal(s[1], 0, "stored");
	assert.deepEqual(await unpackPages(s, noise.length), noise);
	assert.deepEqual(join(await packPages(new Uint8Array(16 * PAGE))), Uint8Array.from([0, 0, 0]));
	assert.deepEqual(await unpackPages(Uint8Array.from([0, 0, 0]), 16 * PAGE), new Uint8Array(16 * PAGE));
	await assert.rejects(unpackPages(Uint8Array.from([1, 7]), 8 * PAGE), /codec/);
	await assert.rejects(unpackPages(Uint8Array.from([1, 0, 1, 2]), 8 * PAGE), /shorter/);
});

test("KWNODE_NET: rtt, jitter and bandwidth in their units", () => {
	assert.deepEqual(parseNet("rtt=40ms,jitter=5ms,bw=50mbit"), { halfRttMs: 20, jitterMs: 5, bitsPerMs: 50_000 });
	assert.deepEqual(parseNet("rtt=1s, bw=2gbit"), { halfRttMs: 500, jitterMs: 0, bitsPerMs: 2e6 });
	assert.deepEqual(parseNet(undefined), { halfRttMs: 0, jitterMs: 0, bitsPerMs: 0 });
	assert.deepEqual(parseNet("rtt=fast"), { halfRttMs: 0, jitterMs: 0, bitsPerMs: 0 });
});

test("KWNODE_NET: frames sent back to back are in flight together, in order", async (t) => {
	install(fakeNode());
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x", { net: "rtt=200ms" });
	const ws = FakeSocket.all[0]!;
	const before = ws.frames(T.ping).length;
	const t0 = performance.now();
	const pings = [node.ping(), node.ping(), node.ping()];
	// Half the round trip each way: 100 ms.
	await sleep(70);
	assert.equal(ws.frames(T.ping).length, before, "none delivered before the latency");
	await sleep(60);
	const at = performance.now() - t0;
	assert.equal(ws.frames(T.ping).length, before + 3, `all three delivered after one latency (${Math.round(at)} ms), not one latency apart`);
	await Promise.all(pings);
	node.close();
});

// --- records ----------------------------------------------------------------------

test("records: split across chunks, both layouts, an empty payload at a chunk's end", () => {
	const q = new ByteQueue();
	const m = execMessage(EXEC_STDOUT, new TextEncoder().encode("hello"));
	q.push(m.subarray(0, 3));
	assert.equal(q.record(true), null);
	q.push(m.subarray(3));
	const r = q.record(true)!;
	assert.equal(r.type, EXEC_STDOUT);
	assert.equal(new TextDecoder().decode(r.payload), "hello");
	// An empty record that ends the queue: take(0) with nothing left.
	q.push(execMessage(EXEC_STDERR));
	assert.deepEqual(q.record(true), { type: EXEC_STDERR, payload: new Uint8Array(0) });
	assert.equal(q.length, 0);
	assert.deepEqual(q.take(0), new Uint8Array(0));
	// kwapp's: u32 length (the type included), u8 type.
	q.push(Uint8Array.from([3, 0, 0, 0, 2, 0xaa]));
	q.push(Uint8Array.from([0xbb]));
	assert.deepEqual(q.record(false), { type: 2, payload: Uint8Array.from([0xaa, 0xbb]) });
	q.push(Uint8Array.from([0, 0, 0, 0, 1]));
	assert.throws(() => q.record(false), /type/);
});

test("EXEC: output, then the exit; a signal; an error; a stream that ends first", async () => {
	const stream = (...msgs: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(c) {
			// Cut anywhere: one byte at a time.
			for (const m of msgs) for (const b of m) c.enqueue(Uint8Array.of(b));
			c.close();
		},
	});
	const out: string[] = [];
	const end = await readExec(stream(execMessage(EXEC_STDOUT, Uint8Array.of(65)), execMessage(EXEC_STDERR, Uint8Array.of(66)), execMessage(EXEC_EXIT, Uint8Array.of(0, 7))), {
		stdout: (b) => out.push(`1${String.fromCharCode(...b)}`), stderr: (b) => out.push(`2${String.fromCharCode(...b)}`),
	});
	assert.deepEqual(out, ["1A", "2B"]);
	assert.deepEqual(end, { status: 7 });
	assert.deepEqual(await readExec(stream(execMessage(EXEC_EXIT, Uint8Array.of(1, 9))), {}), { signal: 9 });
	assert.deepEqual(await readExec(stream(execMessage(4, new TextEncoder().encode("no such program"))), {}), { error: "no such program" });
	assert.ok("error" in await readExec(stream(), {}));
});

// --- commands ---------------------------------------------------------------------

function ctx(o: Partial<HostCommandContext> & { signal?: AbortSignal } = {}): HostCommandContext {
	const sink = () => new WritableStream<Uint8Array | string>();
	return {
		name: "kwrun", args: [], env: {}, cwd: "/", pid: 1, uid: 0, gid: 0, isTTY: { stdin: false, stdout: false, stderr: false }, cols: 0, rows: 0,
		stdin: new ReadableStream({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 }), stdout: sink(), stderr: sink(), signal: new AbortController().signal,
		...o,
	};
}

test("commands: where a program runs and its environment; USER never leaves /kw/home", () => {
	const p = execPlace(ctx({ env: { USER: "ann", TERM: "xterm", LC_ALL: "C", KW_X: "1", SECRET: "s", PATH: "/x" }, cwd: "/kw/data/src", uid: 1000 }));
	assert.deepEqual(p, { env: { TERM: "xterm", LC_ALL: "C", KW_X: "1", HOME: "/kw/home/ann", PATH: p.env.PATH! }, cwd: "/kw/data/src", mkcwd: false });
	assert.deepEqual(execPlace(ctx({ env: { USER: "ann" }, cwd: "/home/ann" })).cwd, "/kw/home/ann");
	assert.equal(execPlace(ctx({ env: { USER: "ann" }, cwd: "/kwx" })).mkcwd, true);
	for (const user of ["../../etc", "a/b", "..", ".", ""]) assert.equal(execPlace(ctx({ env: { USER: user }, uid: 1000 })).env.HOME, "/kw/home/1000", user);
	assert.equal(execPlace(ctx({ env: { LOGNAME: "bob" } })).env.HOME, "/kw/home/bob");
	assert.equal(execPlace(ctx({ env: {}, uid: 0 })).env.HOME, "/kw/home/root");
});

test("commands: signals as results and by name", () => {
	assert.deepEqual(signalResult(15), { signal: "TERM" });
	assert.deepEqual(signalResult(2), { signal: "INT" });
	assert.equal(signalResult(31), 159);
	assert.equal(signalNumber("TERM"), 15);
	assert.equal(signalNumber("sigkill"), 9);
	assert.equal(signalNumber("12"), 12);
	assert.equal(signalNumber("NOPE"), undefined);
});

test("commands: kwrun, kwapp and kwrun with a head parse their options", () => {
	assert.deepEqual(parseKwrun(["-n", "--on", "gpu", "--", "-x", "y"]), { on: "gpu", noStdin: true, args: ["-x", "y"] });
	assert.deepEqual(parseKwrun(["--on=a", "ls", "-l"]), { on: "a", noStdin: false, args: ["ls", "-l"] });
	assert.ok("list" in parseKwrun(["--list"]));
	assert.ok("error" in parseKwrun(["-z", "ls"]));
	assert.ok("error" in parseKwrun([]));

	assert.deepEqual(parseKwapp(["--size", "1280x720", "--fps=60", "--codec", "hevc", "--bitrate", "12", "vkcube"]),
		{ stream: { size: "1280x720", fps: 60, codec: "hevc", bitrate: 12 }, args: ["vkcube"] });
	for (const bad of [["--size", "12", "x"], ["--fps", "0", "x"], ["--codec", "vp9", "x"], ["--bitrate", "-1", "x"], ["--size"], ["--nope", "1", "x"], []]) assert.ok("error" in parseKwapp(bad), bad.join(" "));

	assert.deepEqual(parseKwrunHead(["--gpu", "--label", "site=lan", "--cores=4", "--io", "--why", "make", "-j8"]),
		{ op: "run", noStdin: false, detach: false, why: true, placeOnly: false, want: { gpu: true, labels: { site: "lan" }, cores: 4, io: true }, args: ["make", "-j8"] });
	assert.deepEqual(parseKwrunHead(["--restart", "always", "sleep", "9"]),
		{ op: "run", noStdin: false, detach: true, why: false, placeOnly: false, restart: "always", want: {}, args: ["sleep", "9"] });
	assert.deepEqual(parseKwrunHead(["kwapp", "glxgears"]).op === "run" && (parseKwrunHead(["kwapp", "glxgears"]) as { want: object }).want, { gpu: true });
	assert.deepEqual(parseKwrunHead(["--place"]), { op: "run", noStdin: false, detach: false, why: false, placeOnly: true, want: {}, args: [] });
	assert.deepEqual(parseKwrunHead(["--kill", "12", "INT"]), { op: "kill", id: 12, signo: 2 });
	assert.deepEqual(parseKwrunHead(["-n", "--attach", "3"]), { op: "attach", id: 3, noStdin: true });
	assert.deepEqual(parseKwrunHead(["--top", "-d", "1"]), { op: "top", args: ["-d", "1"] });
	assert.equal((parseKwrunHead(["--kill", "x"]) as { status: number }).status, 1);
	assert.equal((parseKwrunHead(["--kill", "1", "NOPE"]) as { status: number }).status, 1);
	assert.equal((parseKwrunHead(["--on"]) as { status: number }).status, 1);
	assert.equal((parseKwrunHead(["--cores", "0", "x"]) as { status: number }).status, 2);
	assert.equal((parseKwrunHead(["--restart", "sometimes", "x"]) as { status: number }).status, 2);
	assert.equal((parseKwrunHead([]) as { status: number }).status, 2);
});

test("kwtop: one abort listener for the whole run, none left", async () => {
	const ac = new AbortController();
	let live = 0;
	const add = ac.signal.addEventListener.bind(ac.signal), remove = ac.signal.removeEventListener.bind(ac.signal);
	ac.signal.addEventListener = ((t: string, fn: EventListener, o?: AddEventListenerOptions) => (live++, add(t, fn, o))) as typeof add;
	ac.signal.removeEventListener = ((t: string, fn: EventListener) => (live--, remove(t, fn))) as typeof remove;
	const head = { name: "h", closed: false, nodes: async () => [], ps: async () => [] };
	const link = { name: "h", nodes: [], connection: async () => head as never, close() {} };
	assert.equal(await kwtop(ctx({ signal: ac.signal }), link, ["-d", "0.001", "-n", "20"]), 0);
	assert.equal(live, 0);
});

// --- net services across threads ---------------------------------------------------

/** An owner and a worker joined back to back (in order, as one MessagePort). */
function servicePair() {
	const toOwner: NetServiceUp[] = [], toWorker: NetServiceDown[] = [];
	const owner = new NetServiceOwner((m) => toWorker.push(m));
	const worker = new NetServiceWorker((m) => toOwner.push(m));
	const served: { port: number; address: string; on: boolean }[] = [];
	const conns: NetConnection[] = [];
	const stack = {
		serve: (port: number, service: ((ev: NetConnectionEvents, port: number, address: string) => NetConnection) | null, address: string) => {
			served.push({ port, address, on: !!service });
			if (service) stack.services.set(`${address}:${port}`, service);
		},
		services: new Map<string, (ev: NetConnectionEvents, port: number, address: string) => NetConnection>(),
	};
	const pump = () => {
		while (toOwner.length || toWorker.length) {
			for (const m of toOwner.splice(0)) owner.receive(m);
			for (const m of toWorker.splice(0)) worker.receive(stack as never, m);
		}
	};
	const dial = (address: string, port: number, key = `${address}:0`) => {
		const events: string[] = [];
		const ev: NetConnectionEvents = {
			onConnect: () => events.push("connect"), onData: (d) => events.push(`data ${d.length}`), onEnd: () => events.push("end"),
			onDrain: () => events.push("drain"), onClose: (e) => events.push(`close${e ? ` ${e.message}` : ""}`),
		};
		const c = (stack.services.get(`${address}:${port}`) ?? stack.services.get(key))!(ev, port, address);
		conns.push(c);
		return { c, events };
	};
	return { owner, pump, served, dial };
}

test("net services: addresses, ports and networks route to their service, the most specific first", () => {
	const { owner, pump, served, dial } = servicePair();
	const got: string[] = [];
	const service = (name: string) => (ev: NetConnectionEvents, port: number, address: string): NetConnection => {
		got.push(`${name} ${address}:${port}`);
		ev.onConnect();
		return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
	};
	owner.serve(2049, service("nfs"), "10.0.2.4");
	owner.serve(0, service("node"), "10.0.2.100");
	owner.serve(0, service("kw"), "10.88.0.0/16");
	owner.serve(0, service("kw2"), "10.88.2.0/24");
	pump();
	assert.deepEqual(served.map((s) => `${s.address}:${s.port}`), ["10.0.2.4:2049", "10.0.2.100:0", "10.88.0.0/16:0", "10.88.2.0/24:0"]);
	dial("10.0.2.4", 2049);
	dial("10.0.2.100", 2375);
	dial("10.88.2.10", 80, "10.88.2.0/24:0");
	dial("10.88.1.10", 80, "10.88.0.0/16:0");
	const nfs = dial("10.0.2.4", 2049);
	pump();
	assert.deepEqual(got, ["nfs 10.0.2.4:2049", "node 10.0.2.100:2375", "kw2 10.88.2.10:80", "kw 10.88.1.10:80", "nfs 10.0.2.4:2049"]);
	// A service's events during its own call (a synchronous connect) reach the worker.
	assert.deepEqual(nfs.events, ["connect"]);
	// A port no longer served (the worker had not heard yet): the connection closes with why.
	owner.serve(2049, null, "10.0.2.4");
	const gone = dial("10.0.2.4", 2049, "10.0.2.4:2049");
	pump();
	assert.deepEqual(gone.events, ["close nothing serves 10.0.2.4:2049"]);
});

test("net services: the owner's back-pressure reaches the worker's connection, and its drain", () => {
	const { owner, pump, dial } = servicePair();
	let buffered = 0;
	let drain = () => {};
	owner.serve(0, (ev) => {
		drain = () => {
			buffered = 0;
			ev.onDrain();
		};
		ev.onConnect();
		return { write: (d) => void (buffered += d.length), end() {}, destroy() {}, pause() {}, resume() {}, get buffered() { return buffered; } };
	}, "10.0.2.100");
	pump();
	const { c, events } = dial("10.0.2.100", 80);
	pump();
	c.write(new Uint8Array(BUFFERED_REPORT + 1));
	pump();
	assert.equal(c.buffered, BUFFERED_REPORT + 1);
	drain();
	pump();
	assert.equal(c.buffered, 0);
	assert.deepEqual(events, ["connect", "drain"]);
});

// --- KwNode against a fake WebSocket -------------------------------------------------

test("KwNode: connect leaves no timer behind; a refused hello leaves no socket", async (t) => {
	install(fakeNode());
	t.after(restore);
	await sleep(5);
	const before = timers();
	const node = await KwNode.connect("ws://n/#token=x");
	assert.equal(node.offer.name, "fake");
	assert.equal(timers(), before);
	node.close();
	install((s, d) => typeof d !== "string" && queueMicrotask(() => s.message(frame(T.error, 0, [2, 0, 3, 0, ...new TextEncoder().encode("bad")]))));
	await assert.rejects(KwNode.connect("ws://n/#token=y"), /bad/);
	assert.ok(FakeSocket.all.every((s) => s.closed));
	await sleep(5); // (the fake's close event)
	assert.equal(timers(), before);
});

test("KwNode: onLost fires when the node ends the connection, not after close()", async (t) => {
	install(fakeNode());
	t.after(restore);
	const lost: string[] = [];
	const a = await KwNode.connect("ws://n/#token=x");
	a.onLost((e) => lost.push(`a ${e.message}`));
	const b = await KwNode.connect("ws://n/#token=x");
	b.onLost(() => lost.push("b"));
	b.close();
	FakeSocket.all[0]!.serverClose();
	await sleep(5);
	assert.deepEqual(lost, ["a the node closed the connection"]);
	// Registered after the end: never called.
	a.onLost(() => lost.push("late"));
	await sleep(5);
	assert.equal(lost.length, 1);
});

test("KwNode streams: a write waits while the socket holds more than the high-water mark", async (t) => {
	install(fakeNode());
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const s = await node.openStream("vk");
	const ws = FakeSocket.all[0]!;
	ws.bufferedAmount = WS_HIGH_WATER + 1;
	const w = s.writable.getWriter();
	let done = false;
	const p = w.write(new Uint8Array(100)).then(() => (done = true));
	await sleep(30);
	assert.equal(done, false, "the write waited");
	ws.bufferedAmount = 0;
	await p;
	assert.equal(ws.frames(T.data).length, 1);
	node.close();
});

test("KwNode streams: a channel stays taken until the node's CLOSE, across the wrap", async (t) => {
	install(fakeNode());
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const ws = FakeSocket.all[0]!;
	const kept = await node.openStream("service", "a");
	const closedHere = await node.openStream("service", "b");
	closedHere.close();
	// Open and end (the node's CLOSE) every other channel, until the numbers wrap.
	const lastOpen = () => chanOf(ws.sent.findLast((m): m is Uint8Array => typeof m !== "string" && m[0] === T.open)!);
	for (let i = 0; i < 0xffff - 0x100 - 1; i++) {
		const s = await node.openStream("vk");
		ws.message(frame(T.close, lastOpen()));
		s.close();
		if (ws.sent.length > 1024) ws.sent.length = 0;
	}
	await node.openStream("vk");
	const chan = lastOpen();
	assert.ok(chan !== 0x100 && chan !== 0x101, `reused 0x${chan.toString(16)}`);
	// The node's CLOSE frees the closed one.
	ws.message(frame(T.close, 0x101));
	kept.close();
	node.close();
});

test("KwNode streams: a reader's cancel closes the stream; the node's later DATA is dropped", async (t) => {
	install(fakeNode());
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const ws = FakeSocket.all[0]!;
	const s = await node.openStream("smi");
	await s.readable.getReader().cancel();
	assert.equal(ws.frames(T.close).length, 1);
	assert.doesNotThrow(() => ws.message(frame(T.data, 0x100, [1, 2, 3])));
	await assert.rejects(node.openStream("vk").then(() => (node.close(), node.openStream("vk"))), /closed/);
});

test("services: a guest connection's buffered bytes follow the node's socket, then drain", async (t) => {
	install(fakeNode({ offer: { flags: 128 } }));
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const ws = FakeSocket.all[0]!;
	const events: string[] = [];
	const c = serviceConnection(new ServiceNode(node, "ws://n/#token=x", () => {}), "nfs", {
		onConnect: () => events.push("connect"), onData: () => {}, onEnd: () => events.push("end"), onDrain: () => events.push("drain"), onClose: (e) => events.push(`close ${e?.message ?? ""}`),
	});
	await sleep(5);
	assert.deepEqual(events, ["connect"]);
	ws.bufferedAmount = WS_HIGH_WATER + 1;
	for (let i = 0; i < 4; i++) c.write(new Uint8Array(64 << 10));
	await sleep(20);
	assert.ok(c.buffered >= 3 * (64 << 10), `buffered ${c.buffered}`);
	ws.bufferedAmount = 0;
	await sleep(30);
	assert.equal(c.buffered, 0);
	assert.deepEqual(events, ["connect", "drain"]);
	c.destroy();
	assert.equal(ws.frames(T.close).length, 1);
	node.close();
});

test("services: a lost node's next guest connection connects and leases again", async (t) => {
	install(fakeNode({ offer: { flags: 128 } }));
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const logs: string[] = [];
	const sn = new ServiceNode(node, "ws://n/#token=x", (m) => logs.push(m));
	FakeSocket.all[0]!.serverClose();
	await sleep(5);
	assert.ok(node.closed);
	const events: string[] = [];
	const c = serviceConnection(sn, "nfs", {
		onConnect: () => events.push("connect"), onData: () => {}, onEnd: () => {}, onDrain: () => {}, onClose: (e) => events.push(`close ${e?.message ?? ""}`),
	});
	await sleep(20);
	assert.deepEqual(events, ["connect"], "the stream opened on a new connection");
	assert.equal(FakeSocket.all.length, 2);
	assert.equal(FakeSocket.all[1]!.frames(T.lease).length, 1, "the new connection leased");
	assert.ok(logs.some((l) => /services are back/.test(l)));
	c.destroy();
	sn.close();
});

test("services: an unreachable node is tried again only after its backoff", async (t) => {
	install(fakeNode({ offer: { flags: 128 } }));
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const sn = new ServiceNode(node, "ws://n/#token=x", () => {});
	FakeSocket.all[0]!.serverClose();
	await sleep(5);
	// The node is down now: every new connection ends before its offer.
	FakeSocket.server = (s) => queueMicrotask(() => s.serverClose());
	await assert.rejects(sn.open("nfs"));
	const tries = FakeSocket.all.length;
	await assert.rejects(sn.open("nfs"), /unreachable/, "within the backoff: no new attempt");
	assert.equal(FakeSocket.all.length, tries);
	sn.close();
});

test("leases: a node lost between its hello and its lease is skipped, the next one leased", async (t) => {
	install(fakeNode({
		onFrame: (s, f) => {
			if (f[0] === T.ping && s === FakeSocket.all[0]) {
				s.serverClose();
				return true;
			}
			return false;
		},
	}));
	t.after(restore);
	const logs: string[] = [];
	const leased = await leaseRemoteCores(["ws://a/#token=x", "ws://b/#token=y"], 1, 1, (m) => logs.push(m));
	assert.equal(leased.length, 1);
	assert.equal(leased[0]!.url, "ws://b/#token=y");
	assert.equal(leased[0]!.first, 1);
	assert.ok(logs.some((l) => l.includes("closed")), logs.join("\n"));
	assert.ok(!logs.join("\n").includes("token="), "no token in the log");
	for (const r of leased) r.node.close();
});

test("kwrun: Ctrl-C before the stream opened still hangs the program up", async (t) => {
	install(fakeNode({ offer: { flags: 256 } }));
	t.after(restore);
	const node = await KwNode.connect("ws://n/#token=x");
	await node.lease();
	const ws = FakeSocket.all[0]!;
	const ac = new AbortController();
	ac.abort();
	const r = await Promise.race([kwrunCommand([node])(ctx({ args: ["true"], cwd: "/kw", signal: ac.signal })), sleep(500).then(() => "hung")]);
	assert.notEqual(r, "hung");
	assert.equal(ws.frames(T.close).length, 1);
	node.close();
});

test("head: callers at once share one new connection", async (t) => {
	install((s, d) => {
		if (typeof d !== "string") return;
		const m = JSON.parse(d) as { op: string; id?: number };
		queueMicrotask(() => s.message(JSON.stringify(m.op === "hello" ? { op: "hello", version: 1, name: "h" } : { id: m.id, nodes: [] })));
	});
	t.after(restore);
	const link = (await connectHead("ws://h/#token=x", () => {}))!;
	const [a, b] = await Promise.all([link.connection(), link.connection()]);
	assert.equal(a, b);
	assert.equal(FakeSocket.all.length, 2);
	link.close();
	await sleep(5);
	assert.ok(FakeSocket.all.every((s) => s.closed));
});
