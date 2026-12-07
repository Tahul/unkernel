// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead's pure parts: the output ring, the registry file, the probe's
// reports, the command lookups, kwhead.toml.
//
//   node --test node/head/test/

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../config.ts";
import { Meter } from "../probe.ts";
import { Lookups, fileArch } from "../resolve.ts";
import { Ring } from "../ring.ts";
import { readState, writeState, type Saved } from "../store.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (r: Ring, from: number) => [...r.since(from)].map((c) => new TextDecoder().decode(c.data)).join("");

test("ring: keeps the last cap bytes, offsets count every byte", () => {
	const r = new Ring(10);
	r.push(1, bytes("abcdef"));
	r.push(2, bytes("ghijkl"));
	assert.equal(r.total, 12);
	assert.equal(r.start, 2);
	assert.equal(text(r, 2), "cdefghijkl");
	assert.equal(text(r, 7), "hijkl");
	assert.deepEqual([...r.since(5)].map((c) => c.stream), [1, 2]);
	r.push(1, bytes("x".repeat(25)));
	assert.equal(r.start, 27);
	assert.equal(text(r, 27), "x".repeat(10));
	r.forget();
	assert.equal(r.start, 37);
	assert.equal(text(r, 37), "");
});

test("store: an atomic write, mode 600, no temporary file left", () => {
	const dir = mkdtempSync(join(tmpdir(), "kwhead-store-"));
	const path = join(dir, "state.json");
	const saved: Saved = { version: 1, next: 5, programs: [] };
	writeState(path, saved);
	writeState(path, { ...saved, next: 6 });
	assert.deepEqual(readdirSync(dir), ["state.json"]);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(readState(path, () => {})?.next, 6);
	assert.equal(readState(join(dir, "none.json"), () => {}), undefined);
});

test("store: a corrupt file is kept aside, the head starts with its next id", () => {
	const dir = mkdtempSync(join(tmpdir(), "kwhead-store-"));
	const path = join(dir, "state.json");
	const logs: string[] = [];
	writeFileSync(path, `{"version":1,"next":42,"programs":[{"id":41,"sta`);
	const s = readState(path, (m) => logs.push(m));
	assert.deepEqual(s, { version: 1, next: 42, programs: [] });
	assert.ok(!existsSync(path));
	const aside = readdirSync(dir).find((f) => f.startsWith("state.json.corrupt-"))!;
	assert.match(readFileSync(join(dir, aside), "utf8"), /"next":42/);
	assert.match(logs[0]!, /unusable/);
	// Nothing to salvage: an empty registry.
	writeFileSync(path, "\0\0\0");
	assert.equal(readState(path, () => {}), undefined);
	// Another version is not read as this one.
	writeFileSync(path, JSON.stringify({ version: 2, next: 3, programs: [] }));
	assert.equal(readState(path, () => {})?.programs.length, 0);
	// A program it cannot read is dropped, the others kept.
	const good = { id: 1, node: "a", argv: ["x"], cwd: "/", tty: false, client: "c", started: 1, state: "exited", detached: true, attached: 0, stdin: false, output: 0, restarts: 0, run: 1 };
	writeFileSync(path, JSON.stringify({ version: 1, next: 3, programs: [good, { id: "2" }] }));
	assert.deepEqual(readState(path, () => {})?.programs.map((p) => p.id), [1]);
});

test("probe: busy CPUs between two reports, split anywhere", () => {
	const m = new Meter();
	const report = (user: number, idle: number) => `nproc 4\nload 1.50\ncpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\nMemTotal: 1000 kB\nMemAvailable: 400 kB\nkwfs nfs4\ngpu 30, 100, 1000\nend\n`;
	assert.deepEqual(m.feed(report(100, 100)), [], "a first report has no busy CPUs yet");
	const two = report(150, 150);
	assert.deepEqual(m.feed(two.slice(0, 20)), []);
	const [load] = m.feed(two.slice(20));
	assert.equal(load!.cpus, 4);
	assert.equal(load!.busy, 2, "half the jiffies busy, of 4 CPUs");
	assert.equal(load!.load1, 1.5);
	assert.equal(load!.memTotal, 1000 * 1024);
	assert.equal(load!.memAvailable, 400 * 1024);
	assert.equal(load!.kwFs, "nfs4");
	assert.deepEqual(load!.gpus, [{ util: 30, memUsed: 100, memTotal: 1000 }]);
});

test("lookups: an ELF's machine; found kept 60 s, missing 5 s, forgotten, bounded", (t) => {
	const elf = (m: number) => [0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, m & 255, m >> 8];
	assert.equal(fileArch(elf(62)), "x86_64");
	assert.equal(fileArch(elf(183)), "aarch64");
	assert.equal(fileArch(elf(3)), "i386");
	assert.equal(fileArch(elf(999)), "ELF machine 999");
	assert.equal(fileArch([0x23, 0x21, 0x2f]), "script");
	t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	const l = new Lookups();
	l.set("/bin", "gzip", { path: "/bin/gzip", arch: "x86_64" });
	l.set("/bin", "nope", null);
	assert.equal(l.get("/bin", "nope"), null);
	assert.equal(l.get("/usr/bin", "gzip"), undefined, "by PATH");
	t.mock.timers.tick(5001);
	assert.equal(l.get("/bin", "nope"), undefined, "a missing command is looked up again after 5 s");
	assert.deepEqual(l.get("/bin", "gzip"), { path: "/bin/gzip", arch: "x86_64" });
	t.mock.timers.tick(55_000);
	assert.equal(l.get("/bin", "gzip"), undefined);
	l.set("/bin", "gzip", { path: "/bin/gzip", arch: "x86_64" });
	l.set("/usr/bin", "gzip", { path: "/usr/bin/gzip", arch: "x86_64" });
	l.forget("gzip");
	assert.equal(l.size, 0);
	for (let i = 0; i < 5000; i++) l.set("/bin", `c${i}`, null);
	assert.equal(l.size, 1024);
	assert.equal(l.get("/bin", "c4999"), null);
	assert.equal(l.get("/bin", "c0"), undefined, "the oldest went first");
});

test("config: kwhead.toml", () => {
	const c = parseConfig(`name = "h" # a comment
listen = "127.0.0.1:7445"
token = "0123456789abcdef"
allow_origins = ["https://a.example"]
ring = "64K"
[[node]]
name = "a"
url = "ws://10.0.0.1:7443/#token=x"
labels = ["gpu=yes"]
[[node]]
name = "b"
url = "ws://10.0.0.2:7443/#token=y"
client_url = "wss://b.example:7444/#token=y"
[place]
rtt = 2
`, "/etc/kwhead/kwhead.toml");
	assert.equal(c.ring, 65536);
	assert.equal(c.state, "/etc/kwhead/state.json");
	assert.deepEqual(c.listen, { host: "127.0.0.1", port: 7445 });
	assert.deepEqual(c.nodes.map((n) => [n.name, n.clientUrl, n.labels]), [["a", "ws://10.0.0.1:7443/#token=x", { gpu: "yes" }], ["b", "wss://b.example:7444/#token=y", {}]]);
	assert.equal(c.weights.rtt, 2);
	assert.equal(c.weights.cpu, 100);
	const base = `listen = "127.0.0.1:1"\ntoken = "0123456789abcdef"\n`;
	assert.throws(() => parseConfig(`listen = "127.0.0.1:1"\ntoken = "short"\n`, "k"), /at least 16/);
	assert.throws(() => parseConfig(`${base}[[node]]\nname = "a"\nurl = "http://x"\n`, "k"), /url =/);
	assert.throws(() => parseConfig(`${base}[[node]]\nname = "a"\nurl = "ws://x"\n[[node]]\nname = "a"\nurl = "ws://y"\n`, "k"), /same name/);
	assert.throws(() => parseConfig(`${base}[place]\nspeed = 1\n`, "k"), /\[place\] has numbers/);
	assert.throws(() => parseConfig(`${base}what\n`, "k"), /k:3: not key = value/);
});
