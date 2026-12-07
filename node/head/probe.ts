// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The probe program the head keeps on each node that runs programs (a
// shell loop, sandboxed like any EXEC program), and its reports: every 2 s
// a block of lines ending with "end", read into a KwHeadLoad (the
// placement's input, place.ts). A Meter keeps the previous /proc/stat cpu
// line, so a report's busy CPUs are those of the last 2 s.

import type { KwHeadLoad } from "../../js/core/kwhead.ts";

/** Every 2 s: CPUs, the load average, /proc/stat's cpu line, memory, /kw's file system, the GPUs; then "end". */
export const PROBE = `while :; do
echo "nproc $(nproc)"
read l1 rest </proc/loadavg; echo "load $l1"
head -n1 /proc/stat
grep -E '^Mem(Total|Available):' /proc/meminfo
awk '$2 == "/kw" { print "kwfs", $3; exit }' /proc/mounts
[ -e /dev/nvidiactl ] && nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits | sed 's/^/gpu /'
echo end
sleep 2
done`;

export class Meter {
	/** The last cpu line's total and idle jiffies. */
	#cpu: [number, number] | undefined;
	#text = "";

	/** Feeds the probe's stdout; the loads of the reports it completes (none for a first report, which has no busy CPUs yet, or an unreadable one). */
	feed(text: string): KwHeadLoad[] {
		this.#text += text;
		const out: KwHeadLoad[] = [];
		let end: number;
		while ((end = this.#text.indexOf("end\n")) >= 0) {
			const load = this.#report(this.#text.slice(0, end));
			this.#text = this.#text.slice(end + 4);
			if (load) out.push(load);
		}
		return out;
	}

	#report(block: string): KwHeadLoad | undefined {
		const load: KwHeadLoad = { cpus: 0, busy: 0, load1: 0, memTotal: 0, memAvailable: 0, kwFs: "", gpus: [], at: Date.now() };
		let measured = false;
		for (const line of block.split("\n")) {
			const [k, ...v] = line.trim().split(/[\s,]+/);
			const n = v.map(Number);
			if (k === "nproc") load.cpus = n[0]!;
			else if (k === "load") load.load1 = n[0]!;
			else if (k === "MemTotal:") load.memTotal = n[0]! * 1024;
			else if (k === "MemAvailable:") load.memAvailable = n[0]! * 1024;
			else if (k === "kwfs") load.kwFs = v[0]!;
			else if (k === "gpu") load.gpus.push({ util: n[0]!, memUsed: n[1]!, memTotal: n[2]! });
			else if (k === "cpu") {
				// user nice system idle iowait irq softirq steal (guest time is in user's)
				const total = n.slice(0, 8).reduce((a, b) => a + b, 0), idle = n[3]! + n[4]!;
				const was = this.#cpu;
				this.#cpu = [total, idle];
				if (was && total > was[0]) {
					load.busy = Math.round(((total - was[0]) - (idle - was[1])) / (total - was[0]) * 1000) / 1000;
					measured = true;
				}
			}
		}
		load.busy = Math.round(load.busy * load.cpus * 10) / 10;
		return measured && load.cpus && load.memTotal ? load : undefined;
	}
}
