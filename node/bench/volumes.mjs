// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Node volumes against the guest's other storage (node/README.md, Volumes):
// a Debian guest with the given kwnodes runs, as root, the same workloads on
// each mount it finds (block volumes, shared volumes, /kw) and on its own
// /tmp (memory: the floor), then prints a table and writes JSON.
//
//   node node/bench/volumes.mjs --node URL [--node URL]... [--out file.json] [--worker] [--no-cache] [--block-only]
//
// Workloads: 64 MiB written (dd, fsync) and read back cold (caches dropped);
// 1000 files of 4 KiB made in 50 directories, listed (find), all read (cat),
// and deleted (rm -rf); 256 random 4 KiB reads of the 64 MiB file, cold.

import { createKernel } from "../../js/node.ts";
import { KwNode } from "../../js/core/kwnode.ts";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const nodes = args.flatMap((a, i) => (a === "--node" ? [args[i + 1]] : []));
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : undefined;
if (!nodes.length) {
	console.error("usage: node node/bench/volumes.mjs --node URL [--node URL]... [--out file.json] [--worker]");
	process.exit(2);
}
const logs = [];
const vm = await createKernel({
	distro: "vendor/build/distro/debian.erofs", nodes: nodes.map((url) => ({ url, cores: 0 })), worker: args.includes("--worker"),
	log: (m) => logs.push(m), memoryMiB: 2048,
	// Shared volumes are NFS mounts: the guest needs its network (its node addresses).
	net: { kind: "net", backend: { kind: "direct" } },
	// --no-cache: block volumes without their local cache (reads cross the link).
	volumes: { cacheBytes: args.includes("--no-cache") ? 0 : 20 * 2 ** 30, ...(args.includes("--block-only") ? { enabled: () => true } : {}) },
});
const sh = async (script) => {
	const r = await vm.exec("sh", ["-c", script], { user: "root" });
	return String(r.stdout);
};
// The volumes are mounted once the nodes are up: wait until each node's are (or 120 s).
let want = 0;
for (const url of nodes) {
	const n = await KwNode.connect(url, { client: "kwbench volumes" });
	want += n.offer.volumes ? (await n.volumes()).length : 0;
	n.close();
}
for (let i = 0; i < 240; i++) {
	const n = Number((await sh("awk '$2 ~ \"^/mnt/|^/kw$\"' /proc/mounts | wc -l")).trim());
	if (n >= want) break;
	await new Promise((r) => setTimeout(r, 500));
}
const mounts = (await sh("awk '$2 ~ \"^/mnt/|^/kw$\" { print $1, $2 }' /proc/mounts")).trim().split("\n").filter(Boolean).map((l) => {
	const [dev, at] = l.split(" ");
	return { at, kind: dev.startsWith("/dev/") ? `block${args.includes("--no-cache") ? " (no cache)" : ""}` : "shared" };
}).filter((m) => !args.includes("--block-only") || m.kind.startsWith("block"));
mounts.push({ at: "/tmp/kwbench-local", kind: "memory (guest tmpfs)" });

const ms = async (script) => {
	const r = await sh(`s=$(date +%s%N); ${script} >/dev/null 2>&1; e=$(date +%s%N); echo $(( (e-s)/1000000 ))`);
	return Number(r.trim());
};
const results = [];
for (const m of mounts) {
	const d = `${m.at}/.kwbench-${Date.now()}`;
	await sh(`mkdir -p ${d}`);
	const drop = "sync; echo 3 > /proc/sys/vm/drop_caches";
	const r = { mount: m.at, kind: m.kind };
	r.writeMs = await ms(`dd if=/dev/urandom of=${d}/big bs=1M count=64 conv=fsync`);
	await sh(drop);
	r.readMs = await ms(`cat ${d}/big`);
	await sh(drop);
	r.random4kMs = await ms(`i=0; while [ $i -lt 256 ]; do dd if=${d}/big of=/dev/null bs=4k count=1 skip=$(( (i * 2654435761) % 16384 )) 2>/dev/null; i=$((i+1)); done`);
	r.createMs = await ms(`for a in $(seq 50); do mkdir -p ${d}/t/$a; for b in $(seq 20); do head -c 4096 /dev/urandom > ${d}/t/$a/$b; done; done; sync`);
	await sh(drop);
	r.findMs = await ms(`find ${d}/t | wc -l`);
	r.catMs = await ms(`cat ${d}/t/*/* | wc -c`);
	r.rmMs = await ms(`rm -rf ${d}; sync`);
	r.writeMBs = +(64 / (r.writeMs / 1000)).toFixed(1);
	r.readMBs = +(64 / (r.readMs / 1000)).toFixed(1);
	results.push(r);
	console.error(`done ${m.at}`);
}
await vm.stop();
const rows = [["mount", "kind", "write MB/s", "read MB/s", "256 random 4K ms", "1000 files: make ms", "find ms", "cat ms", "rm ms"],
	...results.map((r) => [r.mount, r.kind, r.writeMBs, r.readMBs, r.random4kMs, r.createMs, r.findMs, r.catMs, r.rmMs])];
console.log(rows.map((r) => r.join("\t")).join("\n"));
if (out) writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), results }, null, 2));
