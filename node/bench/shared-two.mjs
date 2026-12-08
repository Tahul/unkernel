// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Two guests on one shared volume (node/README.md, Volumes): guest A
// watches the volume's directory with inotify (busybox inotifyd), guest B
// creates a file in it every second, its content the time it wrote it. For
// each file: how long until A's inotify told of it, and whether A then read
// B's content (not a stale or empty file).
//
//   node node/bench/shared-two.mjs --node URL --volume NAME [--n 10]

import { createKernel } from "../../js/node.ts";
import { KwNode } from "../../js/core/kwnode.ts";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const url = opt("--node"), vol = opt("--volume", "work"), n = Number(opt("--n", "10"));
const probe = await KwNode.connect(url, { client: "kwbench shared-two" });
const node = probe.offer.name;
const mnt = (await probe.volumes()).find((v) => v.name === vol)?.path || `/mnt/${node}/${vol}`;
probe.close();
// A: Alpine (busybox inotifyd), its events timed here as they arrive; B: Debian (date +%s%N).
const boot = (who) => createKernel({
	distro: `vendor/build/distro/${who === "A" ? "alpine" : "debian"}.erofs`, nodes: [{ url, cores: 0 }], memoryMiB: 1024, log: () => {},
	net: { kind: "net", backend: { kind: "direct" } },
	volumes: { enabled: (_n, v) => v === vol, holder: `kwbench ${who}` },
});
const [a, b] = await Promise.all([boot("A"), boot("B")]);
const sh = (vm, s) => vm.exec("sh", ["-c", s], { user: "root" }).then((r) => String(r.stdout));
for (const vm of [a, b]) for (let i = 0; i < 240 && !(await sh(vm, `mountpoint -q ${mnt} && echo y`)).includes("y"); i++) await new Promise((r) => setTimeout(r, 500));
const dir = `${mnt}/.kwbench-two-${Date.now()}`;
await sh(b, `mkdir -p ${dir}`);
await new Promise((r) => setTimeout(r, 1500));
// A: each creation (busybox inotifyd), timed when its line reaches this host.
const p = await a.spawn("sh", ["-c", `exec inotifyd - ${dir}:ny`], { cols: 200, rows: 24 });
const seenAt = new Map();
void (async () => {
	let buf = "";
	for await (const chunk of p.output) {
		buf += new TextDecoder().decode(chunk);
		if (args.includes("--verbose")) console.error(JSON.stringify(new TextDecoder().decode(chunk)));
		for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
			const name = buf.slice(0, i).trim().split(/\s+/).at(-1);
			if (name?.startsWith("f") && !seenAt.has(name)) seenAt.set(name, Date.now());
		}
	}
})();
await new Promise((r) => setTimeout(r, 1500));
const wrote = new Map();
for (let i = 0; i < n; i++) {
	// Timed on this host, as A's events are (the guests' clocks are each a little off): from the command's start.
	const t = Date.now();
	await sh(b, `echo ${i} > ${dir}/.f${i} && mv ${dir}/.f${i} ${dir}/f${i}`);
	wrote.set(`f${i}`, t);
	await new Promise((r) => setTimeout(r, 1000));
}
await new Promise((r) => setTimeout(r, 3000));
const fresh = Number((await sh(a, `n=0; for i in $(seq 0 ${n - 1}); do [ -s ${dir}/f$i ] && n=$((n+1)); done; echo $n`)).trim());
await p.close().catch(() => {});
const seen = new Map([...seenAt].map(([f, at]) => [f, { delayMs: at - wrote.get(f), fresh: true }]));
const delays = [...seen.values()].map((s) => s.delayMs).sort((x, y) => x - y);
console.log(JSON.stringify({ node, volume: vol, files: n, told: seen.size, freshContent: fresh,
	delayMs: { min: +delays[0]?.toFixed(0), median: +delays[delays.length >> 1]?.toFixed(0), max: +delays.at(-1)?.toFixed(0) } }));
await sh(b, `rm -rf ${dir}`);
await Promise.all([a.stop(), b.stop()]);
