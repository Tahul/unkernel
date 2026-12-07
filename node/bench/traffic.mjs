#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What crosses to a kwnode, per workload (node/README.md, Measurements):
// boots Debian through the SDK (createKernel, worker mode, as the CLI's
// --cpus) with --cpus local CPUs and one core of the node at URL, runs each
// workload pinned to the node's CPU (or --cpu N), and prints for each its
// wall time (in the guest), its round trips (RUNs and SYNCs; swap
// requests), the bytes each way by frame type, and where the time went:
// preparing RUNs here, executing on the node (its STATS), the network and
// the node's own work (the rest of the wait), and the rest (the guest
// kernel on its host CPU, idle). Counters are taken from both ends
// (KernelHandle.nodeStats()) before and after each workload.
//
//   node node/bench/traffic.mjs 'ws://HOST:7443/#token=SECRET' [--json] [--cpu N] [--cpus N]
//        [--mem MiB] [--only NAME,...] [--distro FILE]
//
// --mem (default 256) is the guest's memory; the swap workload needs it
// small. Exit 1 when a workload's output is wrong.
import { createKernel } from "../../js/node.ts";

const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const url = argv.find((a) => /^wss?:\/\//.test(a));
if (!url) {
	console.error("usage: node node/bench/traffic.mjs 'ws://HOST:7443/#token=SECRET' [--json] [--cpu N] [--cpus N] [--mem MiB] [--only NAME,...] [--distro FILE]");
	process.exit(2);
}
const json = argv.includes("--json");
const cpus = Number(opt("--cpus", "2"));
const cpu = Number(opt("--cpu", String(cpus)));
const only = opt("--only")?.split(",");
const distro = opt("--distro", new URL("../../vendor/build/distro/debian.erofs", import.meta.url).pathname);

// Each prints one line the check compares; `expect` is what it must print.
const workloads = [
	{ name: "syscalls", what: "4000 syscalls (dd bs=1)", cmd: "dd if=/dev/zero of=/dev/null bs=1 count=2000 2>&1 | tail -1 | cut -d' ' -f1", expect: "2000" },
	{ name: "fork-exec", what: "20 fork+exec of /bin/true", cmd: "for i in $(seq 20); do /bin/true; done; echo done", expect: "done" },
	{ name: "pipeline", what: "seq 20000 | sort -r | md5sum", cmd: "seq 1 20000 | sort -r | md5sum | cut -c1-8", expect: "c7345da8" },
	{ name: "compute", what: "awk, 2M iterations", cmd: "awk 'BEGIN{x=0;for(i=0;i<2000000;i++)x+=i%7;print x}'", expect: "5999995" },
	{ name: "memory", what: "perl, 64 MiB written and read", cmd: "perl -e '$s = \"x\" x (64 << 20); print $s =~ tr/x//, \"\\n\"'", expect: String(64 << 20) },
	{ name: "swap", what: "perl, 320 MiB in a 256 MiB guest, read twice", cmd: "perl -e '$s = \"y\" x (320 << 20); $n = 0; $n += ($s =~ tr/y//) for 1 .. 2; print \"$n\\n\"'", expect: String(640 << 20), swap: true },
].filter((w) => !only || only.includes(w.name));

const log = [];
const vm = await createKernel({
	distro, cpus, memoryMiB: Number(opt("--mem", "256")), worker: true,
	nodes: [url], nodeCores: 1,
	log: (m) => log.push(m),
});
const fail = (msg) => {
	console.error(`traffic: ${msg}\n${log.filter((l) => !l.includes("url:")).slice(-20).join("\n")}`);
	void vm.stop();
	process.exit(1);
};
if (!vm.nodeStats) fail("no nodes");
const sh = (script, ...args) => vm.exec("sh", ["-c", script, "sh", ...args], { user: "root" });
// The node's swap is on once the guest answered (instance.ts swapOn()).
for (let i = 0; ; i++) {
	if ((await sh("cat /proc/swaps")).stdout.includes("/dev/wd")) break;
	if (i > 300) fail("no swap after 30 s");
	await new Promise((r) => setTimeout(r, 100));
}
const node = (await vm.nodeStats()).nodes[0];
if (node?.lease === undefined) fail("no lease");

/** The counters of the node's lease that this run moves: one remote CPU, the swap, the node's view. */
function snapshot(r) {
	const n = r.nodes.find((x) => x.lease === node.lease);
	const c = r.cpus.find((x) => x.cpu === cpu);
	const lease = n?.stats?.leases.find((l) => l.id === node.lease);
	return {
		conns: [n?.traffic, c?.traffic, ...r.swap.filter((s) => s.lease === node.lease).map((s) => s.traffic)].filter(Boolean),
		cpu: c?.stats,
		core: lease?.cores_stats.find((x) => x.core === c?.core),
		types: lease?.types,
		swap: r.swap.filter((s) => s.lease === node.lease).map((s) => s.traffic),
	};
}
const sub = (a, b) => (typeof a === "number" ? a - (b ?? 0) : Object.fromEntries(Object.entries(a ?? {}).map(([k, v]) => [k, sub(v, b?.[k])])));
function frames(s) {
	const out = {};
	for (const t of s.conns) for (const [k, c] of Object.entries(t.frames)) {
		const o = (out[k] ??= { sent: 0, sentBytes: 0, recv: 0, recvBytes: 0 });
		for (const f of Object.keys(o)) o[f] += c[f];
	}
	return out;
}
const sumSwap = (s) => s.swap.reduce((a, t) => ({
	read: a.read + t.swapRead, write: a.write + t.swapWrite,
	readWire: a.readWire + (t.frames.BLK_DATA?.recvBytes ?? 0) + (t.frames.BLK_DATAZ?.recvBytes ?? 0),
	writeWire: a.writeWire + (t.frames.BLK_WRITE?.sentBytes ?? 0) + (t.frames.BLK_WRITEZ?.sentBytes ?? 0),
	requests: a.requests + ["BLK_READ", "BLK_READZ", "BLK_WRITE", "BLK_WRITEZ", "BLK_DISCARD"].reduce((n, k) => n + (t.frames[k]?.sent ?? 0), 0),
}), { read: 0, write: 0, readWire: 0, writeWire: 0, requests: 0 });

const results = [];
let bad = false;
for (const w of workloads) {
	// The worker's stats are at most 500 ms old: settle before and after.
	await new Promise((r) => setTimeout(r, 600));
	const before = snapshot(await vm.nodeStats());
	const r = await sh('t0=$(date +%s%N); out=$(taskset -c "$2" sh -c "$1"); t1=$(date +%s%N); echo "$(( (t1 - t0) / 1000 )) $out"', w.cmd, String(cpu));
	await new Promise((r) => setTimeout(r, 600));
	const after = snapshot(await vm.nodeStats());
	const [us, ...rest] = r.stdout.trim().split(" ");
	const out = rest.join(" ");
	if (out !== w.expect) {
		bad = true;
		console.error(`traffic: ${w.name}: printed ${JSON.stringify(out)} (stderr ${JSON.stringify(r.stderr.slice(-200))}), not ${JSON.stringify(w.expect)}`);
	}
	const fa = frames(after), fb = frames(before);
	const fr = Object.fromEntries(Object.keys(fa).map((k) => [k, sub(fa[k], fb[k])]).filter(([, c]) => c.sent || c.recv));
	const c = after.cpu && sub(after.cpu, before.cpu);
	// A core that never ran has no counters yet.
	const execMs = after.core ? (after.core.exec_ns - (before.core?.exec_ns ?? 0)) / 1e6 : undefined;
	const wallMs = Number(us) / 1000;
	const swap = sub(sumSwap(after), sumSwap(before));
	results.push({
		name: w.name, what: w.what, ok: out === w.expect, wallMs,
		runs: c?.runs ?? 0, syncs: c?.syncs ?? 0, swapRequests: swap.requests,
		prepMs: c?.localMs ?? 0, waitMs: c?.waitMs ?? 0, execMs,
		netNodeMs: execMs === undefined || !c ? undefined : c.waitMs - execMs,
		otherMs: c ? wallMs - c.localMs - c.waitMs : undefined,
		events: c && { syscall: c.syscalls, fault: c.faults, tick: c.ticks, interrupt: c.interrupted, other: c.otherEvents },
		pages: c && { sent: c.pagesSent, again: c.pushes, invalidated: c.invalidations, back: c.dirty },
		frames: fr,
		node: after.core ? { core: sub(after.core, before.core), types: sub(after.types, before.types) } : undefined,
		swap: { read: swap.read, write: swap.write, readWire: swap.readWire, writeWire: swap.writeWire },
	});
}
await sh("poweroff -f").catch(() => {});
await Promise.race([vm.exited, new Promise((r) => setTimeout(r, 3000))]);

if (json) console.log(JSON.stringify({ node: node.name, cpu, results }, null, 1));
else {
	const ms = (v) => (v === undefined ? "-" : v >= 10000 ? `${(v / 1000).toFixed(1)}s` : `${v.toFixed(v < 10 ? 2 : 0)}`);
	const b = (v) => (v >= 2 ** 20 ? `${(v / 2 ** 20).toFixed(1)}M` : v >= 1024 ? `${(v / 1024).toFixed(0)}K` : `${v}`);
	const head = ["workload", "wall ms", "RUNs", "ms/RUN", "prep", "wait", "node exec", "net+node", "other", "sent", "recv", "swap r/w (wire)"];
	const rows = results.map((r) => {
		const tot = Object.values(r.frames).reduce((a, c) => ({ s: a.s + c.sentBytes, r: a.r + c.recvBytes }), { s: 0, r: 0 });
		return [r.name + (r.ok ? "" : " (WRONG)"), ms(r.wallMs), `${r.runs}${r.syncs ? `+${r.syncs}` : ""}${r.swapRequests ? ` +${r.swapRequests} blk` : ""}`,
			r.runs ? (r.waitMs / r.runs).toFixed(3) : "-", ms(r.prepMs), ms(r.waitMs), ms(r.execMs), ms(r.netNodeMs), ms(r.otherMs), b(tot.s), b(tot.r),
			r.swap.read + r.swap.write ? `${b(r.swap.read)}/${b(r.swap.write)} (${b(r.swap.readWire)}/${b(r.swap.writeWire)})` : "-"];
	});
	const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const line = (cells) => cells.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join("  ");
	console.log(`kwnode ${node.name}, the node's CPU ${cpu}; times in ms (prep: building RUNs here; node exec: the node's STATS; other: the rest of the wall time)`);
	console.log(line(head));
	for (const [i, r] of results.entries()) {
		console.log(line(rows[i]));
		const kinds = Object.entries(r.frames).sort((x, y) => y[1].sentBytes + y[1].recvBytes - x[1].sentBytes - x[1].recvBytes)
			.map(([k, c]) => `${k} ${c.sent ? `${c.sent}x ${b(c.sentBytes)} out` : ""}${c.sent && c.recv ? ", " : ""}${c.recv ? `${c.recv}x ${b(c.recvBytes)} in` : ""}`);
		const ev = r.events ? `events ${Object.entries(r.events).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(", ")}; pages ${r.pages.sent} sent, ${r.pages.back} back` : "";
		console.log(`    ${[ev, kinds.join("; ")].filter(Boolean).join("; ")}`);
	}
}
process.exit(bad ? 1 : 0);
