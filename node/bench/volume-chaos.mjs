// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A block volume's node killed in the middle of a guest's write (node/README.md,
// Volumes): the guest writes 128 MiB of random data to the volume and hashes
// it while the node's kwnode is SIGKILLed (systemd starts it again); the write
// must pause and finish, and after the guest reboots (no cache: the reads come
// from the node) the file must hash the same.
//
//   node node/bench/volume-chaos.mjs --node URL --volume NAME --ssh HOST [--kill-after-ms 3000]

import { execSync } from "node:child_process";
import { createKernel } from "../../js/node.ts";
import { KwNode } from "../../js/core/kwnode.ts";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const url = opt("--node"), vol = opt("--volume", "home"), host = opt("--ssh"), killAfter = Number(opt("--kill-after-ms", "3000"));
const probe = await KwNode.connect(url, { client: "kwbench volume-chaos" });
const mnt = (await probe.volumes()).find((v) => v.name === vol)?.path || `/mnt/${probe.offer.name}/${vol}`;
probe.close();
const logs = [];
const boot = () => createKernel({
	distro: "vendor/build/distro/debian.erofs", nodes: [{ url, cores: 0 }], memoryMiB: 1024, log: (m) => logs.push(m),
	net: { kind: "net", backend: { kind: "direct" } }, volumes: { enabled: (_n, v) => v === vol, cacheBytes: 0, holder: "kwbench chaos" },
});
const sh = (vm, s) => vm.exec("sh", ["-c", s], { user: "root" }).then((r) => ({ out: String(r.stdout).trim(), err: String(r.stderr).trim(), code: r.exitCode }));
const mounted = async (vm) => {
	for (let i = 0; i < 240; i++) {
		if ((await sh(vm, `mountpoint -q ${mnt} && echo y`)).out === "y") return;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`${mnt} not mounted`);
};
let vm = await boot();
await mounted(vm);
const t0 = Date.now();
const writing = sh(vm, `head -c 134217728 /dev/urandom | tee ${mnt}/chaos.bin | md5sum | cut -c1-32; sync`);
await new Promise((r) => setTimeout(r, killAfter));
execSync(`ssh ${host} 'systemctl kill -s KILL kwnode'`);
const killedAt = Date.now() - t0;
const w = await writing;
const writeMs = Date.now() - t0;
await vm.stop();
await new Promise((r) => setTimeout(r, 2000));
vm = await boot();
await mounted(vm);
const r = await sh(vm, `md5sum ${mnt}/chaos.bin | cut -c1-32; rm -f ${mnt}/chaos.bin`);
await vm.stop();
const same = !!w.out && w.out === r.out;
console.log(JSON.stringify({ volume: vol, killedAtMs: killedAt, writeMs, wrote: w.out, readBack: r.out, same,
	errors: (w.err + r.err).slice(0, 300), host: logs.filter((l) => /lost|back|unreachable/.test(l)).map((l) => l.replace(/token=[^ ]*/g, "")) }));
process.exit(same ? 0 : 1);
