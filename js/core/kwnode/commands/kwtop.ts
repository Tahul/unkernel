// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `kwtop` (and `kwrun --top`) with a head (node/head/README.md,
// The SDK and the guest): the head's nodes and its running programs,
// redrawn every few seconds until the guest process goes. Each frame is
// two requests to the head; nothing outlives the command.

import type { HostCommand, HostCommandContext, HostCommandResult } from "../../commands.ts";
import type { KwHeadNode, KwHeadProgram } from "../../kwhead.ts";
import { TTY_SIGNALS } from "../../tty.ts";
import type { HeadLink } from "../head.ts";
import { gib, onAbort, table, usage } from "./common.ts";

export const age = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`);

/** A program's state for kwrun --ps and kwtop. */
export function programState(p: KwHeadProgram, now: number): string {
	if (p.state === "exited") return `exited ${p.code}`;
	if (p.state === "killed") return `killed ${TTY_SIGNALS[p.code! - 1] ?? p.code}`;
	if (p.state === "restarting") return `restarting in ${age(Math.max(0, (p.retryAt ?? now) - now))} (${p.last ?? ""})`;
	return p.state === "running" && p.attached ? `running, ${p.attached} attached` : p.state;
}

const KWTOP_USAGE = `usage: kwtop [-d SECONDS] [-n FRAMES]
The kwhead's nodes (CPUs busy of all, load, free memory, GPU use, where /kw
is, leases, round trip from the head, the node's frames in and out since it
started and per second) and its programs that run, every 2 s (-d) until
Ctrl-C, or -n times.
`;

/** The guest's `kwtop` (and `kwrun --top`) with a head. */
export function kwtopCommand(link: HeadLink): HostCommand {
	return (c) => kwtop(c, link, c.args);
}

export async function kwtop(c: HostCommandContext, link: HeadLink, args: readonly string[]): Promise<HostCommandResult> {
	let every = 2, frames = Infinity;
	for (let i = 0; i < args.length; i++) {
		const n = Number(args[i + 1]);
		if (args[i] === "-d" && n > 0) every = n;
		else if (args[i] === "-n" && n >= 1) frames = n;
		else return usage(c, KWTOP_USAGE);
		i++;
	}
	const clear = c.isTTY.stdout && frames > 1;
	const out = c.stdout.getWriter();
	let wake = () => {};
	// One listener for the whole run (one per frame would pile up on the signal).
	const unhook = onAbort(c, () => wake());
	try {
		for (let i = 0; i < frames && !c.signal.aborted; i++) {
			const head = await link.connection();
			const [nodes, programs] = await Promise.all([head.nodes(), head.ps()]);
			await out.write(`${clear ? "\x1b[H\x1b[2J" : i ? "\n" : ""}${topText(head.name, nodes, programs)}`);
			if (i + 1 < frames && !c.signal.aborted) await new Promise<void>((r) => {
				const t = setTimeout(r, every * 1000);
				wake = () => {
					clearTimeout(t);
					r();
				};
			});
		}
	} finally {
		unhook();
		out.releaseLock();
	}
	return 0;
}

const bytes = (b: number) => (b < 1024 ? `${b} B` : b < 2 ** 20 ? `${(b / 1024).toFixed(1)} KiB` : b < 2 ** 30 ? `${(b / 2 ** 20).toFixed(1)} MiB` : `${(b / 2 ** 30).toFixed(2)} GiB`);

function topText(name: string, nodes: readonly KwHeadNode[], programs: readonly KwHeadProgram[]): string {
	const now = Date.now();
	const rows = [["NODE", "STATE", "CPUS BUSY", "LOAD", "MEM FREE", "GPU", "/kw", "LEASES", "RTT", "TRAFFIC IN/OUT", "RATE IN/OUT"]];
	for (const n of nodes) {
		const l = n.load, t = n.traffic;
		rows.push([n.name, n.up ? "up" : "down", l ? `${l.busy}/${l.cpus}` : "-", l ? String(l.load1) : "-", l ? `${gib(l.memAvailable)}/${gib(l.memTotal)}` : "-",
			l?.gpus.length ? l.gpus.map((g) => `${g.util}% ${(g.memUsed / 1024).toFixed(1)}/${(g.memTotal / 1024).toFixed(0)} GiB`).join(", ") : "-",
			l?.kwFs || "-", n.up ? String(n.leases) : "-", n.rttMs === undefined ? "-" : `${n.rttMs} ms`,
			t ? `${bytes(t.inBytes)}/${bytes(t.outBytes)}` : "-", t ? `${bytes(t.inRate)}/s / ${bytes(t.outRate)}/s` : "-"]);
	}
	const live = programs.filter((p) => p.state === "running" || p.state === "restarting");
	const prows = [["ID", "NODE", "STATE", "RESTARTS", "UPTIME", "OUTPUT", "COMMAND"]];
	for (const p of live) {
		prows.push([String(p.id), p.node, programState(p, now), String(p.restarts ?? 0), p.state === "restarting" ? "-" : age(now - (p.run ?? p.started)),
			bytes(p.output), p.argv.join(" ").slice(0, 50)]);
	}
	const down = nodes.filter((n) => !n.up).map((n) => `${n.name}: ${n.error ?? "down"}`);
	return `kwhead ${name}, ${new Date(now).toISOString().replace("T", " ").slice(0, 19)} UTC: ${nodes.filter((n) => n.up).length}/${nodes.length} nodes up, ${live.length} programs running (${programs.length - live.length} ended kept)\n`
		+ table(rows) + (down.length ? `${down.join("\n")}\n` : "") + "\n" + (live.length > 0 ? table(prows) : "no programs running\n");
}
