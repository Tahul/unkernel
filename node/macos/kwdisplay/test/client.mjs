// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwdisplay end to end on its socket (node/DISPLAY.md): HELLO, WELCOME,
// stream 0 decoded by ffmpeg (the last frame as PNG), APPS, TextEdit
// LAUNCHed onto the session's display, a click and typed text read back
// with AppleScript, a WINDOW_OP move, CURSOR, CLIPBOARD both ways, SIMS,
// window outlines (TextEdit's radius) and (with --sim) a booted simulator
// opened in Simulator, its window's SHAPE. Quits only TextEdit if it
// started it. Prints one JSON line of results; exit 1 on a failure.
//
//   node node/macos/kwdisplay/test/client.mjs [--socket PATH] [--png FILE] [--sim] [--scale 1|2] [--codec h264|hevc]

import { connect } from "node:net";
import { execFile as execFileCb, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const sock = opt("--socket", `${homedir()}/Library/Application Support/kwdisplay/kwdisplay.sock`);
const png = opt("--png", "/tmp/kwdisplay-last.png");
const scale = Number(opt("--scale", "1"));
const codec = opt("--codec", "h264");
const T = { hello: 1, ping: 2, launch: 3, appsGet: 4, windowOp: 5, input: 6, clipboard: 7, quitApp: 8, keyframe: 9, simsGet: 0x0b, simOpen: 0x0c,
	welcome: 0x40, pong: 0x41, videoConfig: 0x42, videoFrame: 0x43, tile: 0x44, windows: 0x45, apps: 0x46, launched: 0x47, appExit: 0x48, cursor: 0x49, clip: 0x4a, audio: 0x4b, sims: 0x4c, error: 0x4e, shape: 0x4f };
const enc = new TextEncoder(), dec = new TextDecoder();
// Async: a blocked event loop would hold the socket's records (and their latency).
const run = async (cmd, a, input) => {
	const p = promisify(execFileCb)(cmd, a);
	if (input !== undefined) { p.child.stdin.end(input); }
	return (await p).stdout;
};

const s = connect(sock);
const send = (type, payload = new Uint8Array()) => {
	const b = Buffer.alloc(5 + payload.length);
	b.writeUInt32LE(1 + payload.length, 0);
	b[4] = type;
	Buffer.from(payload).copy(b, 5);
	s.write(b);
};
const sendJson = (type, j) => send(type, enc.encode(JSON.stringify(j)));
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };

const got = { config: new Map(), frames: new Map(), tiles: 0, windows: [], apps: null, launched: null, cursor: 0, clip: null, sims: null, shapes: new Map(), errors: [], latency: [] };
const waiters = [];
const until = (pred, ms, what) => new Promise((res, rej) => {
	if (pred()) return res();
	const w = { pred, res: () => { clearTimeout(t); res(); } };
	waiters.push(w);
	const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error(`timed out: ${what}`)); }, ms);
});
const wake = () => { for (const w of [...waiters]) if (w.pred()) { waiters.splice(waiters.indexOf(w), 1); w.res(); } };

let buf = Buffer.alloc(0);
s.on("data", (d) => {
	buf = Buffer.concat([buf, d]);
	while (buf.length >= 5) {
		const n = buf.readUInt32LE(0);
		if (buf.length < 4 + n) break;
		const type = buf[4], p = buf.subarray(5, 4 + n);
		buf = buf.subarray(4 + n);
		const j = () => JSON.parse(dec.decode(p));
		switch (type) {
			case T.welcome: got.welcome = j(); break;
			case T.videoConfig: { const c = j(); got.config.set(c.stream, c); break; }
			case T.videoFrame: {
				const stream = p.readUInt32LE(0), key = p[4] & 1, captured = p.readDoubleLE(5), nd = p.readUInt16LE(13);
				got.latency.push(Date.now() - captured);
				const data = Buffer.from(p.subarray(15 + nd * 8));
				if (!got.frames.has(stream)) got.frames.set(stream, []);
				got.frames.get(stream).push({ key, data });
				break;
			}
			case T.tile: got.tiles++; break;
			case T.windows: got.windows = j(); break;
			case T.apps: got.apps = j(); break;
			case T.launched: got.launched = j(); break;
			case T.cursor: got.cursor++; break;
			case T.clip: got.clip = j(); break;
			case T.sims: got.sims = j(); break;
			case T.shape: got.shapes.set(p.readUInt32LE(0), p.readUInt32LE(4)); break;
			case T.error: got.errors.push(j().message); break;
		}
		wake();
	}
});

/** Annex B of a stream's frames from its avcC/hvcC (parameter sets first), for ffmpeg. */
function annexB(cfg, frames) {
	const d = Buffer.from(cfg.description, "base64"), sc = Buffer.from([0, 0, 0, 1]), out = [];
	let nalLen;
	if (cfg.codec.startsWith("avc")) {
		nalLen = (d[4] & 3) + 1;
		let o = 6;
		for (let i = 0, ns = d[5] & 31; i < ns; i++) { const l = d.readUInt16BE(o); out.push(sc, d.subarray(o + 2, o + 2 + l)); o += 2 + l; }
		for (let i = 0, np = d[o++]; i < np; i++) { const l = d.readUInt16BE(o); out.push(sc, d.subarray(o + 2, o + 2 + l)); o += 2 + l; }
	} else {
		nalLen = (d[21] & 3) + 1;
		let o = 23;
		for (let a = 0, na = d[22]; a < na; a++) {
			const nn = d.readUInt16BE(o + 1); o += 3;
			for (let i = 0; i < nn; i++) { const l = d.readUInt16BE(o); out.push(sc, d.subarray(o + 2, o + 2 + l)); o += 2 + l; }
		}
	}
	for (const f of frames) for (let o = 0; o + nalLen <= f.data.length;) {
		const l = f.data.readUIntBE(o, nalLen);
		out.push(sc, f.data.subarray(o + nalLen, o + nalLen + l));
		o += nalLen + l;
	}
	return Buffer.concat(out);
}

const results = {};
const fail = [];
const check = (name, ok, extra) => { results[name] = extra ?? ok; if (!ok) fail.push(name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textEditWasRunning = spawnSync("pgrep", ["-x", "TextEdit"]).status === 0;
await new Promise((r, j) => { s.once("connect", r); s.once("error", j); });
try {
	sendJson(T.hello, { version: 1, session: `test-${Date.now()}`, width: 1280, height: 800, scale, fps: 60, codecs: [codec], lossless: true, audio: false, webtransport: false });
	await until(() => got.welcome, 10000, "WELCOME");
	check("welcome", true, { display: got.welcome.display, features: got.welcome.features, webtransport: !!got.welcome.webtransport });
	sendJson(T.appsGet, {});
	await until(() => got.apps, 10000, "APPS");
	check("apps", got.apps.length > 5, got.apps.length);

	sendJson(T.launch, { id: 1, app: "com.apple.TextEdit" });
	await until(() => got.launched, 15000, "LAUNCHED");
	check("launched", !got.launched.error, got.launched);
	await until(() => got.windows.some((w) => w.bundle === "com.apple.TextEdit" && w.kind === "normal" && w.w > 200), 15000, "TextEdit's window");
	// TextEdit may open its file panel first: a new document then.
	let doc = got.windows.find((w) => w.bundle === "com.apple.TextEdit" && w.kind === "normal");
	check("windows", true, got.windows.map((w) => `${w.app}:${w.kind}:${Math.round(w.x)},${Math.round(w.y)},${Math.round(w.w)}x${Math.round(w.h)}`));
	await until(() => got.frames.get(0)?.length > 0, 10000, "a frame of stream 0");

	await run("osascript", ["-e", 'tell application "TextEdit" to make new document']);
	await sleep(1500);
	doc = got.windows.find((w) => w.bundle === "com.apple.TextEdit" && w.kind === "normal");
	const cx = doc.x + doc.w / 2, cy = doc.y + doc.h / 2;
	send(T.input, Buffer.concat([Buffer.from([1]), f32(cx), f32(cy), Buffer.from([0]), Buffer.from([2, 0, 1, 1]), f32(cx), f32(cy), Buffer.from([2, 0, 0, 1]), f32(cx), f32(cy)]));
	await sleep(400);
	const text = "hello from the tab";
	const tb = enc.encode(text), th = Buffer.alloc(3); th[0] = 5; th.writeUInt16LE(tb.length, 1);
	send(T.input, Buffer.concat([th, Buffer.from(tb)]));
	// Key events too: space and k (HID 0x2c, 0x0e: the same key on QWERTY and
	// AZERTY; keys are physical positions, so W's would type Z on AZERTY).
	const key = (u, down) => { const b = Buffer.alloc(6); b[0] = 4; b.writeUInt16LE(u, 1); b[3] = down; b.writeUInt16LE(0, 4); return b; };
	send(T.input, Buffer.concat([key(0x2c, 1), key(0x2c, 0), key(0x0e, 1), key(0x0e, 0)]));
	await sleep(1000);
	const typed = (await run("osascript", ["-e", 'tell application "TextEdit" to get text of front document'])).trim();
	check("typed", typed.toLowerCase().includes(text + " k"), typed);

	const before = { x: doc.x, y: doc.y };
	const op = Buffer.alloc(5 + 16); op.writeUInt32LE(doc.id, 0); op[4] = 4; op.writeFloatLE(100, 5); op.writeFloatLE(120, 9); op.writeFloatLE(600, 13); op.writeFloatLE(400, 17);
	send(T.windowOp, op);
	await until(() => { const w = got.windows.find((x) => x.id === doc.id); return w && Math.abs(w.x - 100) < 2 && Math.abs(w.w - 600) < 2; }, 5000, "the moved window").then(
		() => check("windowOp", true, { before, after: got.windows.find((x) => x.id === doc.id) && { x: 100, y: 120, w: 600, h: 400 } }), (e) => check("windowOp", false, e.message));

	await run("pbcopy", [], "clip from mac " + Date.now());
	await until(() => got.clip, 3000, "CLIPBOARD").then(() => check("clipboardFromMac", true, got.clip.items?.[0]?.type), (e) => check("clipboardFromMac", false, e.message));
	const mark = "clip from tab " + Date.now();
	sendJson(T.clipboard, { items: [{ type: "text/plain", data: mark }] });
	await sleep(500);
	check("clipboardToMac", (await run("pbpaste", [])) === mark);
	check("cursor", got.cursor > 0, got.cursor);

	await sleep(800);
	const frames = got.frames.get(0);
	writeFileSync("/tmp/kwdisplay-s0.bin", annexB(got.config.get(0), frames));
	const ff = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", codec === "hevc" ? "hevc" : "h264", "-i", "/tmp/kwdisplay-s0.bin", "-update", "1", "-frames:v", "100000", png]);
	got.latency.sort((a, b) => a - b);
	check("decoded", ff.status === 0, { frames: frames.length, codec: got.config.get(0).codec, size: `${got.config.get(0).codedWidth}x${got.config.get(0).codedHeight}`, png, tiles: got.tiles, ffmpeg: ff.stderr.toString().slice(0, 200),
		captureToHereMs: { median: got.latency[got.latency.length >> 1], p95: got.latency[Math.floor(got.latency.length * 0.95)] } });

	sendJson(T.simsGet, {});
	await until(() => got.sims, 10000, "SIMS");
	// A booted device, else the first iPhone (SIM_OPEN boots it).
	const ver = (x) => (x.runtime.match(/[\d.]+/)?.[0] ?? "0").split(".").reduce((a, n) => a * 100 + Number(n), 0);
	const booted = got.sims.find((x) => x.state === "Booted") ?? got.sims.filter((x) => x.family === "iPhone").sort((a, b) => ver(b) - ver(a))[0];
	check("sims", got.sims.length > 0, { count: got.sims.length, device: booted?.name });
	if (args.includes("--sim") && booted) {
		// Simulator's window, as any app's: device-shaped, so its outline is a SHAPE.
		const before = got.launched;
		sendJson(T.simOpen, { id: 2, udid: booted.udid });
		await until(() => got.launched !== before && got.launched?.id === 2, 30000, "LAUNCHED for SIM_OPEN");
		check("simOpen", !got.launched.error, got.launched);
		await until(() => got.windows.some((w) => w.bundle === "com.apple.iphonesimulator" && w.kind === "normal" && w.shape !== undefined), 60000, "Simulator's window and its SHAPE").then(
			() => { const w = got.windows.find((x) => x.bundle === "com.apple.iphonesimulator" && x.kind === "normal"); check("simWindow", got.shapes.get(w.id) === w.shape, { title: w.title, w: w.w, h: w.h, shape: w.shape }); },
			(e) => check("simWindow", false, { error: e.message, windows: got.windows.filter((w) => /simulator/i.test(w.bundle)) }));
	}
	const te = got.windows.find((w) => w.bundle === "com.apple.TextEdit" && w.kind === "normal");
	check("outline", typeof te?.radius === "number" && te.radius > 4, te?.radius);
} catch (e) {
	fail.push(e.message);
} finally {
	results.errors = got.errors;
	if (!textEditWasRunning) spawnSync("osascript", ["-e", 'tell application "TextEdit" to quit saving no']);
	s.end();
}
console.log(JSON.stringify({ ok: fail.length === 0, fail, results }));
process.exit(fail.length ? 1 : 0);
