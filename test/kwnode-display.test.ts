// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// DISPLAY streams from the tab's side (js/core/kwnode/display.ts,
// node/DISPLAY.md): the record codec and the input encoder byte for byte,
// a session on a stream of the test's (callbacks, promise methods, records
// split across chunks), WebTransport's ordering against a fake transport,
// and the whole path through a loopback kwnode (zig-out/bin/kwnode) to a
// fake kwdisplay on a unix socket, kwmac included.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KwNode, type KwNodeStream } from "../js/core/kwnode.ts";
import { D, MOD, PHASE, decodeInput, decodeRecord, encodeInput, nodeDisplay, startDisplay, type DisplayInput, type WebTransportClass, type WebTransportLike } from "../js/core/kwnode/display.ts";
import { kwmacCommand, parseKwmac, resolveApp } from "../js/core/kwnode/commands/kwmac.ts";
import { hidUsage } from "../js/core/kwnode/hid.ts";
import type { HostCommandContext } from "../js/core/commands.ts";
import { FakeKwdisplay, audio, cursor, jsonRec, rec, tile, videoFrame } from "./kwdisplay-fake.ts";

const WELCOME = { version: 1, session: "s1", resumed: false, grace: 300, display: { id: 7, width: 1280, height: 800, scale: 2, fps: 60 }, features: ["apps", "sims", "clipboard", "audio"] };

test("input: each event kind encodes to DISPLAY.md's layout and back", () => {
	const events: DisplayInput[] = [
		{ type: "move", x: 10.5, y: 20.25, buttons: 1 },
		{ type: "button", button: 1, down: true, clicks: 2, x: 3, y: 4 },
		{ type: "scroll", dx: -1.5, dy: 12, phase: PHASE.changed, x: 5, y: 6 },
		{ type: "key", usage: 0x04, down: true, modifiers: MOD.command | MOD.shift },
		{ type: "text", text: "日本語" },
		{ type: "gesture", gesture: 1, phase: PHASE.began, amount: 0.25, x: 7, y: 8 },
		{ type: "modifiers", modifiers: MOD.option },
	];
	const b = encodeInput(events);
	assert.equal(b.length, 10 + 12 + 18 + 6 + (3 + 9) + 15 + 3);
	assert.deepEqual(decodeInput(b), events);
	const v = new DataView(b.buffer);
	// move: u8 1, f32 x, f32 y, u8 buttons
	assert.equal(b[0], 1);
	assert.equal(v.getFloat32(1, true), 10.5);
	assert.equal(v.getFloat32(5, true), 20.25);
	assert.equal(b[9], 1);
	// button: u8 2, u8 button, u8 down, u8 clicks, f32 x, f32 y
	assert.deepEqual([...b.subarray(10, 14)], [2, 1, 1, 2]);
	// key at 40: u8 4, u16 usage, u8 down, u16 modifiers
	assert.deepEqual([...b.subarray(40, 46)], [4, 0x04, 0, 1, 9, 0]);
	// text at 46: u8 5, u16 n, UTF-8
	assert.deepEqual([...b.subarray(46, 49)], [5, 9, 0]);
	assert.equal(new TextDecoder().decode(b.subarray(49, 58)), "日本語");
});

test("keys: KeyboardEvent.code to HID usages", () => {
	const want: Record<string, number> = {
		KeyA: 0x04, KeyZ: 0x1d, Digit1: 0x1e, Digit9: 0x26, Digit0: 0x27, Enter: 0x28, Escape: 0x29, Space: 0x2c, Backquote: 0x35,
		F1: 0x3a, F12: 0x45, F13: 0x68, F24: 0x73, ArrowUp: 0x52, Numpad1: 0x59, Numpad0: 0x62, NumpadEnter: 0x58, IntlBackslash: 0x64,
		ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3, MetaRight: 0xe7, IntlRo: 0x87, Lang1: 0x90,
	};
	for (const [code, usage] of Object.entries(want)) assert.equal(hidUsage(code), usage, code);
	assert.equal(hidUsage("F25"), 0);
	assert.equal(hidUsage("Unidentified"), 0);
});

test("records: each kwdisplay record decodes", () => {
	const d = (r: Uint8Array) => decodeRecord(r[4]!, r.subarray(5));
	assert.deepEqual(d(jsonRec(D.welcome, WELCOME)), { type: "welcome", welcome: WELCOME });
	const pong = new Uint8Array(16);
	new DataView(pong.buffer).setFloat64(0, 1.5, true);
	new DataView(pong.buffer).setFloat64(8, 2.5, true);
	assert.deepEqual(d(rec(D.pong, pong)), { type: "pong", sent: 1.5, now: 2.5 });
	const vc = d(jsonRec(D.videoConfig, { stream: 0, codec: "avc1.64002a", codedWidth: 2560, codedHeight: 1600, description: btoa("\x01\x64") }));
	assert.equal(vc.type, "videoConfig");
	if (vc.type === "videoConfig") assert.deepEqual([...vc.config.description], [1, 0x64]);
	const vf = d(rec(D.videoFrame, videoFrame(3, true, 1234.5, [{ x: 1, y: 2, w: 3, h: 4 }], Uint8Array.of(9, 9))));
	assert.deepEqual(vf.type === "videoFrame" && { ...vf.frame, data: [...vf.frame.data] }, { stream: 3, key: true, captured: 1234.5, dirty: [{ x: 1, y: 2, w: 3, h: 4 }], data: [9, 9] });
	const t = d(rec(D.tile, tile(0, 10, 20, 30, 40, Uint8Array.of(0x89))));
	assert.deepEqual(t.type === "tile" && { ...t.tile, data: [...t.tile.data] }, { stream: 0, x: 10, y: 20, w: 30, h: 40, format: 1, data: [0x89] });
	const c = d(rec(D.cursor, cursor(4, 5, 2, Uint8Array.of(1, 2))));
	assert.deepEqual(c.type === "cursor" && c.cursor.shown && [c.cursor.hotX, c.cursor.hotY, c.cursor.scale, [...c.cursor.png]], [4, 5, 2, [1, 2]]);
	assert.deepEqual(d(rec(D.cursor, Uint8Array.of(0))), { type: "cursor", cursor: { shown: false } });
	const a = d(rec(D.audio, audio(1, 99, Uint8Array.of(7))));
	assert.deepEqual(a.type === "audio" && [a.audio.stream, a.audio.captured, [...a.audio.data]], [1, 99, [7]]);
	assert.deepEqual(d(jsonRec(D.appExit, { pid: 5, bundle: "b" })), { type: "appExit", pid: 5, bundle: "b" });
	assert.deepEqual(d(jsonRec(D.error, { message: "no" })), { type: "error", message: "no" });
	assert.deepEqual(d(rec(0x7f)), { type: "unknown", code: 0x7f });
});

test("kwmac: command lines and app names", () => {
	assert.deepEqual(parseKwmac(["--on", "mac", "open", "-W", "Safari", "x"]), { on: "mac", cmd: "open", app: "Safari", args: ["x"], wait: true, join: false });
	assert.deepEqual(parseKwmac(["open", "-a", "TextEdit"]), { cmd: "open", app: "TextEdit", args: [], wait: false, join: false });
	assert.deepEqual(parseKwmac(["sim", "--boot", "iPhone 17"]), { cmd: "sim", sim: "iPhone 17", boot: true });
	assert.ok("error" in parseKwmac(["frob"]));
	const apps = [{ name: "Safari", bundle: "com.apple.Safari", path: "/Applications/Safari.app", icon: "", running: false }];
	assert.equal(resolveApp("safari", apps), "com.apple.Safari");
	assert.equal(resolveApp("Safari.app", apps), "com.apple.Safari");
	assert.equal(resolveApp("com.example.Thing", apps), "com.example.Thing");
	assert.equal(resolveApp("/Applications/X.app", apps), "/Applications/X.app");
	assert.equal(resolveApp("Nope", apps), undefined);
});

/** A stream of the test's: what the session writes, and records to send it. */
function pipe() {
	const written: { type: number; payload: Uint8Array }[] = [];
	let buf = new Uint8Array(0);
	let ctl!: ReadableStreamDefaultController<Uint8Array>;
	let closed = false;
	const stream: KwNodeStream = {
		readable: new ReadableStream({ start: (c) => void (ctl = c) }),
		writable: new WritableStream({
			write(chunk) {
				const b = new Uint8Array(buf.length + chunk.length);
				b.set(buf);
				b.set(chunk, buf.length);
				let o = 0;
				while (b.length - o >= 5) {
					const n = new DataView(b.buffer, o, 4).getUint32(0, true);
					if (b.length - o < 4 + n) break;
					written.push({ type: b[o + 4]!, payload: b.slice(o + 5, o + 4 + n) });
					o += 4 + n;
				}
				buf = b.slice(o);
			},
		}),
		close() {
			if (closed) return;
			closed = true;
			try { ctl.close(); } catch {}
		},
	};
	return { stream, written, push: (b: Uint8Array) => ctl.enqueue(b), end: () => stream.close() };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("session: HELLO, callbacks, promise methods, records split across chunks", async () => {
	const p = pipe();
	const s = startDisplay(p.stream, { session: "abc", width: 1280.4, height: 800, scale: 2 });
	await tick();
	assert.equal(p.written[0]!.type, D.hello);
	const hello = JSON.parse(new TextDecoder().decode(p.written[0]!.payload));
	assert.deepEqual(hello, { version: 1, session: "abc", width: 1280, height: 800, scale: 2, fps: 60, codecs: ["hevc", "h264"], lossless: true, audio: true, webtransport: false });
	const seen: string[] = [];
	s.onWindows = (w) => seen.push(`windows ${w.length}`);
	s.onVideoFrame = (f) => seen.push(`frame ${f.captured}`);
	// WELCOME and WINDOWS in one chunk, split mid-record into three.
	const all = new Uint8Array([...jsonRec(D.welcome, WELCOME), ...jsonRec(D.windows, [{ id: 1, pid: 2, app: "A", bundle: "a", title: "t", x: 0, y: 0, w: 10, h: 10, kind: "normal", focused: true, minimized: false }])]);
	p.push(all.subarray(0, 3));
	p.push(all.subarray(3, 40));
	p.push(all.subarray(40));
	assert.deepEqual(await s.ready, WELCOME);
	await tick();
	assert.equal(s.windows.length, 1);
	const launched = s.launch("com.apple.TextEdit", { args: ["-x"] });
	await tick();
	const l = JSON.parse(new TextDecoder().decode(p.written.at(-1)!.payload));
	assert.deepEqual(l, { id: l.id, app: "com.apple.TextEdit", args: ["-x"] });
	p.push(jsonRec(D.launched, { id: l.id, pid: 42, bundle: "com.apple.TextEdit" }));
	assert.deepEqual(await launched, { pid: 42, bundle: "com.apple.TextEdit" });
	const failed = s.launch("x");
	await tick();
	p.push(jsonRec(D.launched, { id: JSON.parse(new TextDecoder().decode(p.written.at(-1)!.payload)).id, error: "running elsewhere" }));
	await assert.rejects(failed, /running elsewhere/);
	const apps = s.apps();
	await tick();
	assert.equal(p.written.at(-1)!.type, D.appsGet);
	p.push(jsonRec(D.apps, [{ name: "Safari", bundle: "com.apple.Safari", path: "/x", icon: "", running: true }]));
	assert.equal((await apps)[0]!.name, "Safari");
	const exited = s.exited(42);
	p.push(jsonRec(D.appExit, { pid: 42, bundle: "com.apple.TextEdit" }));
	await exited;
	const sim = s.simOpen("U1", true);
	await tick();
	p.push(jsonRec(D.simWindow, { udid: "U1", stream: 2, width: 402, height: 874, scale: 3, title: "iPhone" }));
	assert.equal((await sim).stream, 2);
	// The tab's records, byte for byte.
	s.windowOp(9, "moveResize", { x: 1, y: 2, w: 300, h: 200 });
	s.input([{ type: "key", usage: 0x2c, down: true, modifiers: 0 }]);
	s.quitApp(42);
	s.keyframe(0);
	s.simInput("U1", { type: "touch1-down", x: 1, y: 2, width: 402, height: 874 });
	s.clipboard({ items: [{ type: "text/plain", data: "hi" }] });
	await tick();
	const [op, inp, quit, kf, si, cb] = p.written.slice(-6);
	assert.equal(op!.type, D.windowOp);
	const ov = new DataView(op!.payload.buffer);
	assert.deepEqual([ov.getUint32(0, true), op!.payload[4], ov.getFloat32(5, true), ov.getFloat32(9, true), ov.getFloat32(13, true), ov.getFloat32(17, true)], [9, 4, 1, 2, 300, 200]);
	assert.deepEqual(decodeInput(inp!.payload), [{ type: "key", usage: 0x2c, down: true, modifiers: 0 }]);
	assert.deepEqual([quit!.type, ...quit!.payload], [D.quitApp, 42, 0, 0, 0]);
	assert.deepEqual([kf!.type, ...kf!.payload], [D.keyframe, 0, 0, 0, 0]);
	assert.deepEqual(JSON.parse(new TextDecoder().decode(si!.payload)), { type: "touch1-down", x: 1, y: 2, width: 402, height: 874, udid: "U1" });
	assert.equal(cb!.type, D.clipboard);
	// The end rejects what waits.
	const waiting = s.sims();
	p.end();
	await assert.rejects(s.exited(1).then(() => waiting), /ended/);
	assert.deepEqual(await s.closed, {});
	assert.deepEqual(seen, ["windows 1"]);
});

/** A WebTransport of the test's: uni streams and datagrams it pushes, what the session writes. */
function fakeTransport() {
	let uni!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>, dgIn!: ReadableStreamDefaultController<Uint8Array>;
	const bidiWritten: Uint8Array[] = [], dgWritten: Uint8Array[] = [];
	let url = "", opts: unknown;
	let closeT!: () => void;
	const t: WebTransportLike = {
		ready: Promise.resolve(),
		closed: new Promise((r) => (closeT = () => r(undefined))),
		datagrams: { readable: new ReadableStream({ start: (c) => void (dgIn = c) }), writable: new WritableStream({ write: (c) => void dgWritten.push(c) }) },
		incomingUnidirectionalStreams: new ReadableStream({ start: (c) => void (uni = c) }),
		createBidirectionalStream: async () => ({ readable: new ReadableStream(), writable: new WritableStream({ write: (c) => void bidiWritten.push(c) }) }),
		close: () => closeT(),
	};
	const WT = function (u: string, o: unknown) { url = u; opts = o; return t; } as unknown as WebTransportClass;
	return {
		WT, bidiWritten, dgWritten, get url() { return url; }, get opts() { return opts; },
		uniRecord: (r: Uint8Array) => uni.enqueue(new ReadableStream({ start: (c) => { c.enqueue(r); c.close(); } })),
		datagram: (r: Uint8Array) => dgIn.enqueue(r),
	};
}

test("WebTransport: token, frames in captured order (late ones dropped, a key frame asked), moves as datagrams", async () => {
	const p = pipe();
	const f = fakeTransport();
	const s = startDisplay(p.stream, { width: 800, height: 600, host: "mac.local", WebTransport: f.WT });
	const frames: string[] = [], sounds: number[] = [];
	s.onVideoFrame = (x) => frames.push(`${x.captured}${x.key ? "k" : ""}`);
	s.onAudio = (a) => sounds.push(a.captured);
	await tick();
	assert.equal(JSON.parse(new TextDecoder().decode(p.written[0]!.payload)).webtransport, true);
	const hash = "ab".repeat(32);
	p.push(jsonRec(D.welcome, { ...WELCOME, webtransport: { port: 4443, path: "/kwd", token: "tok", certificateHashes: [hash] } }));
	for (let i = 0; i < 20 && s.transport !== "webtransport"; i++) await tick();
	assert.equal(s.transport, "webtransport");
	assert.equal(f.url, "https://mac.local:4443/kwd");
	const h = (f.opts as { serverCertificateHashes: { algorithm: string; value: Uint8Array }[] }).serverCertificateHashes[0]!;
	assert.equal(h.algorithm, "sha-256");
	assert.equal(h.value.length, 32);
	assert.equal(h.value[0], 0xab);
	assert.deepEqual([...f.bidiWritten[0]!], [3, 0, ...new TextEncoder().encode("tok")]);
	f.uniRecord(rec(D.videoFrame, videoFrame(0, true, 100, [], Uint8Array.of(1))));
	await tick();
	f.uniRecord(rec(D.videoFrame, videoFrame(0, false, 120, [], Uint8Array.of(1))));
	await tick();
	f.uniRecord(rec(D.videoFrame, videoFrame(0, false, 110, [], Uint8Array.of(1)))); // late: dropped, KEYFRAME
	await tick();
	f.uniRecord(rec(D.videoFrame, videoFrame(0, false, 130, [], Uint8Array.of(1)))); // a delta before the key frame: dropped
	await tick();
	f.uniRecord(rec(D.videoFrame, videoFrame(0, true, 140, [], Uint8Array.of(1))));
	f.datagram(rec(D.audio, audio(0, 77, Uint8Array.of(1))));
	await tick();
	assert.deepEqual(frames, ["100k", "120", "140k"]);
	assert.deepEqual(sounds, [77]);
	assert.equal(p.written.filter((r) => r.type === D.keyframe).length, 1);
	s.input([{ type: "move", x: 1, y: 2, buttons: 0 }]);
	s.input([{ type: "move", x: 1, y: 2, buttons: 0 }, { type: "button", button: 0, down: true, clicks: 1, x: 1, y: 2 }]);
	await tick();
	assert.equal(f.dgWritten.length, 1);
	assert.equal(f.bidiWritten.length, 2);
	assert.equal(p.written.filter((r) => r.type === D.input).length, 0);
	p.end();
	await s.closed;
});

// ---- through a loopback kwnode to a fake kwdisplay --------------------------------------

const kwnodeBin = join(resolve(process.env.KW_ZIG_OUT ?? "zig-out"), "bin", "kwnode");
const skip = (process.platform !== "linux" && process.platform !== "darwin" && "kwnode runs on Linux and macOS") || (!existsSync(kwnodeBin) && `no ${kwnodeBin} (zig build first)`);
const TOKEN = "s3cret-display";

async function startNode(display: string): Promise<{ proc: ChildProcess; url: string }> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	const dir = mkdtempSync(join(tmpdir(), "kwdisplay-"));
	const cfg = join(dir, "node.toml");
	writeFileSync(cfg, `cores = 1\nram = "256M"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\ndisplay = "unix:${display}"\n`);
	const proc = spawn(kwnodeBin, ["--config", cfg], { stdio: ["ignore", "ignore", "pipe"] });
	let log = "";
	proc.stderr!.on("data", (b: Buffer) => (log += b.toString()));
	const deadline = Date.now() + 10000;
	while (!log.includes("listening on")) {
		if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`kwnode did not start:\n${log}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	return { proc, url: `ws://127.0.0.1:${port}/#token=${TOKEN}` };
}

function command(args: string[]) {
	const out: string[] = [], err: string[] = [];
	const dec = new TextDecoder();
	const sink = (to: string[]) => new WritableStream<Uint8Array | string>({ write: (c) => void to.push(typeof c === "string" ? c : dec.decode(c)) });
	const c: HostCommandContext = {
		name: "kwmac", args, env: {}, cwd: "/", pid: 1, uid: 0, gid: 0, isTTY: { stdin: false, stdout: false, stderr: false }, cols: 0, rows: 0,
		stdin: new ReadableStream({ start: (ctl) => ctl.close() }), stdout: sink(out), stderr: sink(err), signal: new AbortController().signal,
	};
	return { c, out: () => out.join(""), err: () => err.join("") };
}

test("loopback: a DISPLAY stream through kwnode to kwdisplay; kwmac on the session", { skip, timeout: 60_000 }, async () => {
	const sock = join(mkdtempSync(join(tmpdir(), "kwd-")), "kwdisplay.sock");
	const kwd = await FakeKwdisplay.listen(sock);
	const n = await startNode(sock);
	try {
		const node = await KwNode.connect(n.url);
		assert.equal(node.offer.display, true);
		await node.lease({ cores: 0 });
		const d = nodeDisplay(node, n.url);
		assert.equal(d.host, "127.0.0.1");
		const kwmac = kwmacCommand([d]);
		// No session and no embedder: kwmac says so.
		const none = command(["apps"]);
		assert.equal(await kwmac(none.c), 1);
		assert.match(none.err(), /nothing here shows/);
		const next = kwd.session();
		const s = await d.open({ session: "sess-1", width: 1024, height: 768, scale: 1 });
		const fake = await next;
		const hello = fake.json<{ session: string; width: number; webtransport: boolean }>(await fake.waitFor(D.hello));
		assert.equal(hello.session, "sess-1");
		assert.equal(hello.width, 1024);
		assert.equal(hello.webtransport, false, "Node has no WebTransport");
		fake.send(jsonRec(D.welcome, { ...WELCOME, session: "sess-1" }));
		assert.equal((await s.ready).session, "sess-1");
		const got: unknown[] = [];
		s.onVideoConfig = (c) => got.push(c.codec);
		s.onVideoFrame = (f) => got.push(f.data.length);
		s.onTile = (t) => got.push(`tile ${t.w}`);
		s.onCursor = (c) => got.push(c.shown);
		fake.send(jsonRec(D.videoConfig, { stream: 0, codec: "avc1.64002a", codedWidth: 1024, codedHeight: 768, description: "AQ==" }));
		fake.send(rec(D.videoFrame, videoFrame(0, true, Date.now(), [], new Uint8Array(200_000).fill(7)))); // more than one DATA frame
		fake.send(rec(D.tile, tile(0, 0, 0, 16, 16, Uint8Array.of(1))));
		fake.send(rec(D.cursor, Uint8Array.of(0)));
		s.input([{ type: "button", button: 0, down: true, clicks: 1, x: 12.5, y: 40 }]);
		const inp = await fake.waitFor(D.input);
		assert.deepEqual(decodeInput(inp), [{ type: "button", button: 0, down: true, clicks: 1, x: 12.5, y: 40 }]);
		for (let i = 0; i < 100 && got.length < 4; i++) await tick();
		assert.deepEqual(got, ["avc1.64002a", 200_000, "tile 16", false]);
		// kwmac on the open session: apps (an APPS_GET answered), open (LAUNCH answered).
		const from = fake.records.length;
		const apps = command(["apps"]);
		const appsDone = kwmac(apps.c);
		await fake.waitFor(D.appsGet, from);
		fake.send(jsonRec(D.apps, [{ name: "TextEdit", bundle: "com.apple.TextEdit", path: "/System/Applications/TextEdit.app", icon: "", running: false }]));
		assert.equal(await appsDone, `NAME      BUNDLE              RUNNING\nTextEdit  com.apple.TextEdit\n`);
		const from2 = fake.records.length;
		const open = command(["open", "TextEdit", "doc.txt"]);
		const openDone = kwmac(open.c);
		await fake.waitFor(D.appsGet, from2);
		fake.send(jsonRec(D.apps, [{ name: "TextEdit", bundle: "com.apple.TextEdit", path: "/x", icon: "", running: false }]));
		const launch = fake.json<{ id: string; app: string; args: string[] }>(await fake.waitFor(D.launch, from2));
		assert.deepEqual([launch.app, launch.args], ["com.apple.TextEdit", ["doc.txt"]]);
		fake.send(jsonRec(D.launched, { id: launch.id, pid: 501, bundle: "com.apple.TextEdit" }));
		assert.equal(await openDone, 0);
		// kwdisplay going ends the session.
		fake.socket.end();
		await s.closed;
		assert.equal(d.session, null);
		node.close();
	} finally {
		n.proc.kill();
		kwd.close();
	}
});
