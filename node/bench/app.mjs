// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A native GPU app on a kwnode, measured from here (node/README.md, Native
// GPU apps): runs CMD under the node's kwapp, decodes its stream with this
// machine's ffmpeg, and prints the frame rate, bitrate and, through the
// clock offset its pings measure, encoded there to decoded here. With
// --probe the program is bench/app-probe.py, whose picture shows the time
// it was drawn and a square that each key press flips: drawn to encoded
// (the node alone), drawn to decoded here (motion to photon), and key press
// sent to the decoded picture that shows it (input to photon, on this
// clock alone).
// --png FILE saves the last frame; --view shows the stream in a window
// (this machine's ffplay; no input goes back from it); --secs 0 runs until
// the program exits.
//
//   node node/bench/app.mjs URL [--secs 10] [--size 1920x1080] [--fps 120] [--codec h264|hevc]
//        [--bitrate 30] [--png FILE] [--view] (--probe | -- CMD [ARGS...])
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { KwNode } from "../../js/core/kwnode.ts";
import { openApp, wallNow } from "../../js/core/kwnode/app.ts";

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const opts = dash < 0 ? argv : argv.slice(0, dash);
const opt = (name, def) => (opts.includes(name) ? opts[opts.indexOf(name) + 1] : def);
const url = opts[0];
const probe = opts.includes("--probe");
const cmd = probe ? ["python3", "-c", readFileSync(new URL("app-probe.py", import.meta.url), "utf8")] : dash < 0 ? [] : argv.slice(dash + 1);
if (!url || !cmd.length) {
	console.error("usage: node node/bench/app.mjs URL [--secs 10] [--size WxH] [--fps N] [--codec h264|hevc] [--bitrate MBIT] [--png FILE] [--view] (--probe | -- CMD...)");
	process.exit(2);
}
const secs = Number(opt("--secs", 10));
const codec = opt("--codec", "h264");
const png = opt("--png");
const view = opts.includes("--view");
const WARMUP_MS = 1500;
const CROP = 192; // the rows decoded for the probe's marks

const node = await KwNode.connect(url, { client: "bench/app" });
await node.lease({ cores: 0 });
if (!node.offer.execGpu) throw new Error(`kwnode ${node.offer.name} does not run programs on its GPU`);
const app = await openApp(node, {
	argv: cmd, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/kw/home/user" }, cwd: "/kw/home/user",
	size: opt("--size", "1920x1080"), fps: Number(opt("--fps", 120)), codec, bitrate: Number(opt("--bitrate", 30)),
});
app.onStderr = (b) => process.stderr.write(b);

/**
 * One FLV video tag (enhanced FLV for HEVC): ffmpeg's FLV demuxer gives each
 * frame as it comes, where a raw stream's parser waits for the next one.
 */
function tag(seq, key, data, ms) {
	const head = codec === "h264"
		? Buffer.from([(key ? 0x10 : 0x20) | 7, seq ? 0 : 1, 0, 0, 0])
		: Buffer.concat([Buffer.from([0x80 | (key ? 0x10 : 0x20) | (seq ? 0 : 3)]), Buffer.from("hvc1")]);
	const t = Buffer.alloc(11);
	t[0] = 9;
	t.writeUIntBE(head.length + data.length, 1, 3);
	t.writeUIntBE(ms & 0xffffff, 4, 3);
	t[7] = (ms >> 24) & 0x7f;
	const end = Buffer.alloc(4);
	end.writeUInt32BE(11 + head.length + data.length);
	return Buffer.concat([t, head, data, end]);
}
let cfg;
const stream = [];
let decoder, viewer;
const sent = []; // when the frames given to the decoder were encoded, in order
const st = { frames: 0, bytes: 0, t0: 0, t1: 0, tn: 0, f0: 0, b0: 0, encode: [], arrive: [], deliver: [], m2p: [], i2p: [] };
let press = null, pressed = 0, square = 0;

app.onConfig = (c) => {
	cfg = c;
	const head = Buffer.concat([Buffer.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]), tag(true, true, Buffer.from(c.description), 0)]);
	stream.push(head);
	console.log(`config: ${c.codec} ${c.width}x${c.height} at ${c.fps} fps, "${c.title}"`);
	decoder = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
		"-flags", "low_delay", "-threads", "1", "-f", "flv", "-i", "pipe:0", "-vf", `crop=iw:${CROP}:0:0`, "-fps_mode", "passthrough",
		// One thread for the raw output too: its frame threads hold a frame back.
		"-threads", "1",
		"-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"], { stdio: ["pipe", "pipe", "inherit"] });
	decoder.stdin.write(head);
	if (view) {
		viewer = spawn("ffplay", ["-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-flags", "low_delay",
			"-framedrop", "-window_title", c.title, "-f", "flv", "-i", "pipe:0"], { stdio: ["pipe", "ignore", "inherit"] });
		viewer.stdin.on("error", () => {});
		viewer.stdin.write(head);
	}
	let pending = Buffer.alloc(0);
	const size = c.width * CROP;
	decoder.stdout.on("data", (b) => {
		pending = pending.length ? Buffer.concat([pending, b]) : b;
		while (pending.length >= size) {
			decoded(pending.subarray(0, size), c.width);
			pending = pending.subarray(size);
		}
	});
};

app.onFrame = (f) => {
	const now = wallNow();
	const t = tag(false, f.key, f.data, Math.round((st.frames * 1000) / cfg.fps));
	if (png) stream.push(t);
	sent.push(f.encoded);
	decoder?.stdin.write(t);
	if (viewer?.exitCode === null) viewer.stdin.write(t);
	st.frames++;
	st.bytes += f.data.length;
	if (!st.t0) st.t0 = now;
	st.tn = now;
	if (now - st.t0 < WARMUP_MS) {
		st.t1 = now;
		st.f0 = st.frames;
		st.b0 = st.bytes;
	} else st.arrive.push(now + app.clock.offset - f.encoded);
};

function decoded(gray, width) {
	const now = wallNow();
	const encoded = sent.shift();
	if (encoded === undefined || now - st.t0 < WARMUP_MS) return;
	const server = now + app.clock.offset;
	st.deliver.push(server - encoded);
	if (!probe) return;
	let t = 0;
	for (let i = 41; i >= 0; i--) t = t * 2 + (gray[16 * width + i * 32 + 16] > 128 ? 1 : 0);
	st.encode.push(encoded - t);
	st.m2p.push(server - t);
	const s = gray[128 * width + 64] > 128 ? 1 : 0;
	if (press && s === press.want) {
		st.i2p.push(now - press.at);
		press = null;
	}
	square = s;
}

const pinger = setInterval(() => app.ping(), 100);
const keys = probe && setInterval(() => {
	if (!st.t0 || wallNow() - st.t0 < WARMUP_MS || (press && wallNow() - press.at < 1000)) return;
	press = { at: wallNow(), want: square ^ 1 };
	pressed++;
	app.input("k space 1");
	app.input("k space 0");
}, 150);
if (secs) setTimeout(() => app.close(), secs * 1000);
const exit = await app.exit;
clearInterval(pinger);
if (keys) clearInterval(keys);
decoder?.stdin.end();
viewer?.kill();
await new Promise((r) => (decoder ? decoder.on("close", r) : r()));

const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1) : "-");
const line = (name, a) => `${name}: median ${pct(a, 0.5)} ms, p95 ${pct(a, 0.95)} ms (${a.length})`;
const dur = (st.tn - st.t1) / 1000;
console.log(`exit: ${JSON.stringify(exit)}`);
console.log(`round trip ${app.clock.rtt.toFixed(1)} ms (best of ${app.clock.samples} pings), kwnode ping ${(await node.ping()).toFixed(1)} ms`);
console.log(`frames: ${st.frames}, ${((st.frames - st.f0) / dur).toFixed(1)} fps and ${(((st.bytes - st.b0) * 8) / dur / 1e6).toFixed(2)} Mbit/s after the first ${WARMUP_MS} ms`);
console.log(line("encoded to arrived here", st.arrive));
console.log(line("encoded to decoded here", st.deliver));
if (probe) {
	console.log(line("drawn to encoded (the node: grab, encode)", st.encode));
	console.log(line("drawn to decoded here (motion to photon)", st.m2p));
	console.log(line(`key press to decoded picture (input to photon; ${pressed} presses)`, st.i2p));
}
node.close();
if (png && cfg) {
	const raw = `${png}.flv`;
	writeFileSync(raw, Buffer.concat(stream));
	const r = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", raw, "-update", "1", png], { stdio: "inherit" });
	await new Promise((res) => r.on("close", res));
	console.log(`last frame: ${png}`);
}
