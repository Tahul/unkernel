// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwnode's hot paths without a kernel (node/README.md, Measurements): RUN
// and EVENT round trips of a one-instruction guest (an SVC), the same with
// a page written each run (local write fault, XOR write-back), and swap
// store throughput (BLK_WRITE and BLK_READ, plain and packed, 256 KiB
// requests, 16 in flight; first over fresh pages, then over the same
// 64 MiB), STATS round trips, and with --echo PORT a SERVICE stream to an
// echo server this script runs on PORT (the node lists
// `echo=tcp:127.0.0.1:PORT` in its services): 64-byte round trips and
// 64 KiB chunks' throughput. Raw TCP, or WebSocket with --ws. With --pid
// (the kwnode's, on this machine) each line adds the node's CPU time per
// operation.
//
//   node node/bench/frames.mjs HOST:PORT TOKEN [--ws] [--secs 3] [--pid PID] [--echo PORT]
import { connect, createServer } from "node:net";
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const [hostPort, token] = argv;
if (!hostPort || !token) {
	console.error("usage: node node/bench/frames.mjs HOST:PORT TOKEN [--ws] [--secs 3]");
	process.exit(2);
}
const ws = argv.includes("--ws");
const secs = Number(argv[argv.indexOf("--secs") + 1] || 3);
const pid = argv.includes("--pid") ? argv[argv.indexOf("--pid") + 1] : null;
/** The node's CPU time so far, [user, system] in microseconds. */
const nodeCpu = () => {
	if (!pid) return [0, 0];
	const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
	return [Number(f[11]) * 1e4, Number(f[12]) * 1e4]; // clock ticks of 10 ms
};
const cpuNote = (cpu0, ops) => {
	if (!pid) return "";
	const [u, s] = nodeCpu();
	return `, node CPU ${((u - cpu0[0] + s - cpu0[1]) / ops).toFixed(1)} us each (user ${((u - cpu0[0]) / ops).toFixed(1)})`;
};
const [host, port] = [hostPort.slice(0, hostPort.lastIndexOf(":")), Number(hostPort.slice(hostPort.lastIndexOf(":") + 1))];

/** One connection: send(frame), next() -> the next frame (a Buffer). */
async function open() {
	const queue = [];
	const waiters = [];
	const push = (f) => (waiters.length ? waiters.shift()(f) : queue.push(f));
	let send;
	if (ws) {
		const sock = new WebSocket(`ws://${hostPort}/`);
		sock.binaryType = "arraybuffer";
		await new Promise((res, rej) => ((sock.onopen = res), (sock.onerror = rej)));
		sock.onmessage = (e) => push(Buffer.from(e.data));
		send = (f) => sock.send(f);
		send.close = () => sock.close();
	} else {
		const sock = connect(port, host);
		sock.setNoDelay(true);
		await new Promise((res, rej) => (sock.once("connect", res), sock.once("error", rej)));
		sock.write("KWN1");
		let buf = Buffer.alloc(0);
		sock.on("data", (d) => {
			buf = buf.length ? Buffer.concat([buf, d]) : d;
			while (buf.length >= 4) {
				const n = buf.readUInt32LE(0);
				if (buf.length < 4 + n) break;
				push(buf.subarray(4, 4 + n));
				buf = buf.subarray(4 + n);
			}
		});
		send = (f) => {
			const len = Buffer.alloc(4);
			len.writeUInt32LE(f.length);
			sock.write(Buffer.concat([len, f]));
		};
		send.close = () => sock.destroy();
	}
	const next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));
	return { send, next };
}

function frame(type, chan, body) {
	const f = Buffer.alloc(4 + body.length);
	f[0] = type;
	f.writeUInt16LE(chan, 2);
	body.copy(f, 4);
	return f;
}
const str = (s) => {
	const b = Buffer.from(s);
	const l = Buffer.alloc(2);
	l.writeUInt16LE(b.length);
	return Buffer.concat([l, b]);
};
const u = (bits, v) => {
	const b = Buffer.alloc(bits / 8);
	if (bits === 64) b.writeBigUInt64LE(BigInt(v));
	else if (bits === 32) b.writeUInt32LE(v);
	else if (bits === 16) b.writeUInt16LE(v);
	else b[0] = v;
	return b;
};

const c = await open();
c.send(frame(0x01, 0, Buffer.concat([u(16, 1), str(token), str("bench/frames.mjs")])));
let f = await c.next();
if (f[0] !== 0x02) throw new Error(`no offer: type ${f[0]}`);
c.send(frame(0x03, 0, Buffer.concat([u(16, 1), u(64, 0)])));
f = await c.next();
if (f[0] !== 0x04) throw new Error(`no lease: type ${f[0]} ${f.subarray(8).toString()}`);
const swapBytes = Number(f.readBigUInt64LE(4 + 4 + 2 + 8 + 8));

const PAGE = 4096;
const code = 0x400000, data = 0x500000;
// The page encoding "runs" of a page holding `words` (u32) at offset 0.
function codePage(words) {
	const b = Buffer.alloc(1 + 4 + words.length * 4 + 4);
	b[0] = 2;
	b.writeUInt16LE(0, 1);
	b.writeUInt16LE(words.length * 4, 3);
	words.forEach((w, i) => b.writeUInt32LE(w, 5 + i * 4));
	b.writeUInt16LE(PAGE - words.length * 4, 5 + words.length * 4);
	return b;
}
function run(pages, x0) {
	const regs = Buffer.alloc(800);
	regs.writeBigUInt64LE(BigInt(x0), 0);
	regs.writeBigUInt64LE(BigInt(data), 8);
	regs.writeBigUInt64LE(BigInt(code), 31 * 8 + 8); // pc
	const head = Buffer.concat([u(64, 0x1000), u(64, 0), u(32, 0), regs, u(32, 0), u(32, pages.length)]);
	return frame(0x10, 0, Buffer.concat([head, ...pages]));
}
const page = (va, perm, enc) => Buffer.concat([u(64, va), u(8, perm), enc]);

async function roundTrips(name, first, each) {
	let x = 1;
	c.send(run(first, x));
	await expectEvent();
	let n = 0;
	const t0 = performance.now(), cpu0 = nodeCpu();
	while (performance.now() - t0 < secs * 1000) {
		c.send(run(each, ++x));
		await expectEvent();
		n++;
	}
	const ms = performance.now() - t0;
	console.log(`${name}: ${(n / (ms / 1000)).toFixed(0)} round trips/s, ${((ms * 1000) / n).toFixed(1)} us each${cpuNote(cpu0, n)}`);
}
async function expectEvent() {
	for (;;) {
		const e = await c.next();
		if (e[0] === 0x13) continue; // DIRTY
		if (e[0] !== 0x11) throw new Error(`expected EVENT, got ${e[0]}: ${e.subarray(6).toString()}`);
		if (e.readUInt32LE(4) !== 1) throw new Error(`expected a syscall, got event ${e.readUInt32LE(4)}`);
		return e;
	}
}

// svc #0
await roundTrips("RUN/EVENT, svc", [page(code, 5, codePage([0xd4000001]))], []);
// str x0, [x1]; svc #0 (a fresh address space: pgd differs by nothing, so drop first)
await roundTrips("RUN/EVENT, a page written", [page(code, 5, codePage([0xf9000020, 0xd4000001])), page(data, 3, Buffer.from([0]))], []);

// Swap store: 256 KiB requests, 16 in flight.
const REQ = 256 << 10, WINDOW = 16;
const payload = Buffer.alloc(REQ);
for (let i = 0; i < REQ; i += 8) payload.writeUInt32LE((i * 2654435761) >>> 0 & 0xff00ff, i); // half compressible
async function blk(name, make, reply, span = Math.min(64 << 20, swapBytes), once = false) {
	let id = 0, done = 0, bytes = 0;
	const t0 = performance.now(), cpu0 = nodeCpu();
	const issue = () => c.send(make(id++, ((id * REQ) % span)));
	for (let i = 0; i < WINDOW; i++) issue();
	while (performance.now() - t0 < secs * 1000 && !(once && id * REQ >= span)) {
		const r = await c.next();
		if (r[0] !== reply) throw new Error(`${name}: got type ${r[0]}`);
		if (r.readInt32LE(8) !== 0) throw new Error(`${name}: status ${r.readInt32LE(8)}`);
		done++;
		bytes += REQ;
		issue();
	}
	for (let i = 0; i < WINDOW; i++) await c.next();
	done += WINDOW;
	bytes += WINDOW * REQ;
	const s = (performance.now() - t0) / 1000;
	console.log(`${name}: ${(bytes / s / 2 ** 20).toFixed(0)} MiB/s, ${(done / s).toFixed(0)} requests/s${cpuNote(cpu0, done)}`);
}
const hdr = (id, off) => Buffer.concat([u(32, id), u(64, off), u(32, REQ)]);
await blk("BLK_WRITE, fresh pages", (id, off) => frame(0x32, 0, Buffer.concat([hdr(id, off), payload])), 0x33, swapBytes - (swapBytes % REQ), true);
await blk("BLK_WRITE", (id, off) => frame(0x32, 0, Buffer.concat([hdr(id, off), payload])), 0x33);
await blk("BLK_READ", (id, off) => frame(0x30, 0, hdr(id, off)), 0x31);
// Packed: every page non-zero, stored (the client side's deflate is not measured).
const map = Buffer.alloc(REQ / PAGE / 8, 0xff);
await blk("BLK_WRITEZ", (id, off) => frame(0x37, 0, Buffer.concat([hdr(id, off), map, u(8, 0), payload])), 0x33);
await blk("BLK_READZ", (id, off) => frame(0x35, 0, hdr(id, off)), 0x36);

{
	let n = 0;
	const t0 = performance.now(), cpu0 = nodeCpu();
	while (performance.now() - t0 < secs * 1000) {
		c.send(frame(0x40, 0, Buffer.alloc(0)));
		if ((await c.next())[0] !== 0x41) throw new Error("expected STATS_REPLY");
		n++;
	}
	const ms = performance.now() - t0;
	console.log(`STATS: ${(n / (ms / 1000)).toFixed(0)} round trips/s, ${((ms * 1000) / n).toFixed(1)} us each${cpuNote(cpu0, n)}`);
}

const echoPort = argv.includes("--echo") ? Number(argv[argv.indexOf("--echo") + 1]) : 0;
if (echoPort) {
	const echo = createServer((s) => {
		s.setNoDelay(true);
		s.pipe(s);
	});
	await new Promise((r) => echo.listen(echoPort, "127.0.0.1", r));
	const chan = 0x100;
	c.send(frame(0x20, chan, Buffer.concat([u(8, 6), str("echo")])));
	f = await c.next();
	if (f[0] !== 0x21) throw new Error(`no stream: type ${f[0]} ${f.subarray(8).toString()}`);
	// Bytes echoed so far; waits until at least `total`.
	let got = 0;
	const upTo = async (total) => {
		while (got < total) {
			const d = await c.next();
			if (d[0] !== 0x22) throw new Error(`expected DATA, got ${d[0]}`);
			got += d.length - 4;
		}
	};
	let n = 0;
	let t0 = performance.now(), cpu0 = nodeCpu();
	const small = frame(0x22, chan, Buffer.alloc(64, 1));
	while (performance.now() - t0 < secs * 1000) {
		c.send(small);
		await upTo(++n * 64);
	}
	let ms = performance.now() - t0;
	console.log(`SERVICE stream, 64 B echoed: ${(n / (ms / 1000)).toFixed(0)} round trips/s, ${((ms * 1000) / n).toFixed(1)} us each${cpuNote(cpu0, n)}`);
	const CHUNK = 64 << 10, AHEAD = 16, base = got;
	const big = frame(0x22, chan, Buffer.alloc(CHUNK, 2));
	let sent = 0;
	n = 0;
	t0 = performance.now();
	cpu0 = nodeCpu();
	for (; sent < AHEAD; sent++) c.send(big);
	while (performance.now() - t0 < secs * 1000) {
		await upTo(base + ++n * CHUNK);
		c.send(big);
		sent++;
	}
	await upTo(base + sent * CHUNK);
	ms = performance.now() - t0;
	console.log(`SERVICE stream, 64 KiB chunks echoed: ${((sent * CHUNK) / (ms / 1000) / 2 ** 20).toFixed(0)} MiB/s${cpuNote(cpu0, sent)}`);
	echo.close();
}
c.send.close();
process.exit(0);
