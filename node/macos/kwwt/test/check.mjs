// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

// Browser interop check for kwwt: starts examples/echo, serves a page on
// http://localhost (a secure context) that connects with
// serverCertificateHashes, sends the token, takes the uni-stream records and
// datagrams, sends datagrams and bidi records back, and reports latency
// (timestamps in the records; one machine, one clock), throughput and loss.
// Runs once on 127.0.0.1 and once on the tailnet address if there is one.
//
//   ./build.sh
//   node test/check.mjs [--rate 120] [--size 100000] [--seconds 5] [--chrome PATH]
//
// Chrome: --chrome, $CHROME, Google Chrome.app, or Playwright's cached
// headless shell. Exit 1 when a run fails or loses more than 2% of streams.

import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const opt = { rate: 120, size: 100000, seconds: 5, dgramRate: 100, chrome: process.env.CHROME };
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i].replace(/^--/, "").replace(/-(.)/g, (_, c) => c.toUpperCase());
  opt[k] = k === "chrome" ? process.argv[i + 1] : Number(process.argv[i + 1]);
}

function findChrome() {
  if (opt.chrome) return opt.chrome;
  const app = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(app)) return app;
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  for (const d of existsSync(cache) ? readdirSync(cache).sort().reverse() : []) {
    if (!d.startsWith("chromium_headless_shell")) continue;
    for (const sub of ["chrome-headless-shell-mac-arm64", "chrome-mac"]) {
      const p = join(cache, d, sub, "chrome-headless-shell");
      if (existsSync(p)) return p;
    }
  }
  throw new Error("no Chrome: pass --chrome PATH");
}

function tailnetIp() {
  for (const bin of ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    try {
      const ip = execFileSync(bin, ["ip", "-4"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim().split("\n")[0];
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
    } catch {}
  }
  return null;
}

// The page: everything measured in the tab. Records are `u32 length, u8
// type, payload`; ours carry `u32 seq, f64 sent` (ms, wall clock).
const page = `<!doctype html><meta charset=utf-8><script type=module>
const q = new URLSearchParams(location.search);
const seconds = +q.get("seconds"), dgramRate = +q.get("dgramRate");
const now = () => performance.timeOrigin + performance.now();
const head = (b) => { const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { len: v.getUint32(0, true), type: b[4], seq: v.getUint32(5, true), sent: v.getFloat64(9, true) }; };
const rec = (type, seq, size = 17) => { const b = new Uint8Array(size), v = new DataView(b.buffer);
  v.setUint32(0, size - 4, true); b[4] = type; v.setUint32(5, seq, true); v.setFloat64(9, now(), true); return b; };
const out = { uni: [], uniBytes: 0, uniFirst: 0, uniLast: 0, reordered: 0, dgram: [], dgramRtt: [], streamRtt: [], errors: [] };
try {
  const hash = Uint8Array.from(atob(q.get("hash")), (c) => c.charCodeAt(0));
  const t0 = now();
  const wt = new WebTransport("https://" + q.get("host") + ":" + q.get("port") + "/kwdisplay",
    { serverCertificateHashes: [{ algorithm: "sha-256", value: hash }] });
  await wt.ready;
  out.connectMs = now() - t0;
  const bidi = await wt.createBidirectionalStream();
  const w = bidi.writable.getWriter();
  const token = new TextEncoder().encode("test");
  await w.write(new Uint8Array([token.length & 255, token.length >> 8, ...token]));

  (async () => { // uni streams: one record each
    let maxSeq = -1;
    for await (const s of wt.incomingUnidirectionalStreams) {
      (async () => {
        const chunks = []; let n = 0;
        for await (const c of s) { chunks.push(c); n += c.byteLength; }
        const t = now(), b = new Uint8Array(n); let o = 0;
        for (const c of chunks) { b.set(c, o); o += c.byteLength; }
        const h = head(b);
        if (h.len + 4 !== n) out.errors.push("bad uni record length " + n);
        if (h.seq < maxSeq) out.reordered++; else maxSeq = h.seq;
        out.uni.push(t - h.sent); out.uniBytes += n;
        out.uniFirst ||= t; out.uniLast = t;
      })().catch((e) => out.errors.push("uni: " + e));
    }
  })().catch(() => {});

  (async () => { // datagrams: AUDIO-like from the server, our echoes back
    for await (const d of wt.datagrams.readable) {
      const h = head(d), t = now();
      if (h.type === 0x4b) out.dgram.push(t - h.sent);
      else if (h.type === 0x06) out.dgramRtt.push(t - h.sent);
    }
  })().catch(() => {});

  (async () => { // bidi echoes, reassembled from the byte stream
    let buf = new Uint8Array(0);
    for await (const c of bidi.readable) {
      const nb = new Uint8Array(buf.length + c.length); nb.set(buf); nb.set(c, buf.length); buf = nb;
      while (buf.length >= 4) {
        const len = new DataView(buf.buffer, buf.byteOffset).getUint32(0, true);
        if (buf.length < len + 4) break;
        out.streamRtt.push(now() - head(buf).sent); buf = buf.slice(len + 4);
      }
    }
  })().catch(() => {});

  const dw = wt.datagrams.writable.getWriter();
  const end = now() + seconds * 1000;
  let i = 0;
  while (now() < end) { // INPUT moves as datagrams, a bidi record every 10th
    await dw.write(rec(0x06, i));
    if (i % 10 === 0) await w.write(rec(0x02, i));
    i++;
    await new Promise((r) => setTimeout(r, 1000 / dgramRate));
  }
  out.dgramSent = i;
  await new Promise((r) => setTimeout(r, 1500));
  wt.close();
} catch (e) { out.errors.push(String(e && e.stack || e)); }
await fetch("/result", { method: "POST", body: JSON.stringify(out) });
</script>`;

function stats(v) {
  if (!v.length) return "none";
  const s = [...v].sort((a, b) => a - b), p = (x) => s[Math.round((s.length - 1) * x)].toFixed(2);
  return `n=${s.length} median ${p(0.5)} ms p95 ${p(0.95)} ms max ${p(1)} ms`;
}

async function run(chrome, host, server) {
  let resolve;
  const result = new Promise((r) => (resolve = r));
  const http = createServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => { res.end(); resolve(JSON.parse(body)); });
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(page);
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const qs = new URLSearchParams({ host, port: server.port, hash: server.hash, seconds: opt.seconds, dgramRate: opt.dgramRate });
  const profile = mkdtempSync(join(tmpdir(), "kwwt-chrome-"));
  const browser = spawn(chrome, ["--headless=new", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", `http://localhost:${http.address().port}/?${qs}`], { stdio: "ignore" });
  const timeout = setTimeout(() => resolve({ errors: ["timed out"] }), (opt.seconds + 30) * 1000);
  const r = await result;
  clearTimeout(timeout);
  browser.kill();
  http.close();
  await new Promise((ok) => browser.once("exit", ok).exitCode !== null && ok());
  try { // Chrome's helper processes may still be writing to it
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}

  const expected = Math.floor(opt.rate * opt.seconds), dgExpected = Math.floor(opt.dgramRate * opt.seconds);
  const loss = r.uni ? 1 - r.uni.length / expected : 1;
  const secs = (r.uniLast - r.uniFirst) / 1000;
  console.log(`\n${host}: connect ${r.connectMs?.toFixed(1)} ms`);
  if (r.errors?.length) console.log("  errors:", r.errors.slice(0, 5).join("; "));
  if (r.uni) {
    console.log(`  uni records (${opt.size} B at ${opt.rate}/s): ${r.uni.length}/${expected} received, ` +
      `${r.reordered} out of order; latency ${stats(r.uni)}; ` +
      `throughput ${secs > 0 ? ((r.uniBytes * 8) / secs / 1e6).toFixed(1) : "?"} Mbit/s`);
    console.log(`  server datagrams: ${r.dgram.length}/${dgExpected} received; latency ${stats(r.dgram)}`);
    console.log(`  tab datagrams echoed: ${r.dgramRtt.length}/${r.dgramSent}; round trip ${stats(r.dgramRtt)}`);
    console.log(`  bidi records echoed: round trip ${stats(r.streamRtt)}`);
  }
  return !r.errors?.length && loss <= 0.02;
}

const chrome = findChrome();
const echoBin = join(root, "target/aarch64-apple-darwin/release/examples/echo");
if (!existsSync(echoBin)) throw new Error("build it first: ./build.sh");
const echo = spawn(echoBin, ["--rate", opt.rate, "--size", opt.size, "--seconds", opt.seconds, "--dgram-rate", opt.dgramRate].map(String),
  { stdio: ["pipe", "pipe", "inherit"] });
const server = JSON.parse(await new Promise((r) => createInterface({ input: echo.stdout }).once("line", r)));
console.log(`echo on UDP ${server.port}; chrome ${chrome}`);

let ok = true;
for (const host of ["127.0.0.1", tailnetIp()].filter(Boolean)) ok = (await run(chrome, host, server)) && ok;
echo.stdin.end();
await new Promise((r) => echo.once("exit", r));
process.exit(ok ? 0 : 1);
