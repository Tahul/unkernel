// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `kwrun` with a head (node/head/README.md): a program runs
// through the head, so it can outlive this guest: `kwrun --detach` starts
// one and prints its id, `--ps` lists the head's programs, `--attach ID`
// shows one's output (what the head kept, then as it comes) and ends with
// its status. The head places a program (Placement) unless `--on` names a
// node; one that is an ELF of the guest's architecture runs here, in the
// guest. The guest process going hangs an owned program up (as kwnode
// does), and detaches an attached client; stdin is read only while the
// program runs.

import type { HostCommand, HostCommandContext, HostCommandResult } from "../../commands.ts";
import { KwHeadError, type KwHead, type KwHeadIo, type KwHeadNode, type KwHeadPlace, type KwHeadPlacement, type KwHeadProgram, type KwHeadRestart } from "../../kwhead.ts";
import type { PipeOptions, Subprocess } from "../../tty.ts";
import { EXEC_PATH } from "../exec.ts";
import type { HeadLink } from "../head.ts";
import { execPlace, gib, onAbort, say, signalNumber, signalResult, table } from "./common.ts";
import { age, kwtop, programState } from "./kwtop.ts";

const KWRUN_USAGE = `usage: kwrun [-n] [-d|--detach] [--restart on-failure|always] [--why]
             [--on NODE | --gpu --label KEY=VALUE --io --cores N] [--] CMD [ARGS...]
       kwrun --place [--why] [--gpu ...] [CMD [ARGS...]]
       kwrun --attach ID | --wait ID | --kill ID [SIGNAL]
       kwrun --ps | --list | --top
Runs CMD natively on a kwnode through the kwhead, in /kw: the current
directory if it is under /kw, else /kw/home/USER. The head picks the node
(the command found there as a program it runs; free cores, memory, /kw
local or over NFS, distance) unless --on names one: --gpu needs a GPU
(kwapp too), --label one of kwhead.toml's labels, --io counts /kw over NFS
more, --cores the cores it keeps busy; --why shows the choice. An aarch64
program that no node runs runs here, in the guest. -n: stdin from
/dev/null. --detach: it keeps running without this process (and this
guest); kwrun prints its id. --restart: the head starts it again when it
ends (on-failure: unless it exited 0), on another node if its node is
gone; implies --detach. --place: prints the node it would use (by this
guest's distance, as for docker --context). --attach: its output, what the
head kept (the last 1 MiB) and then as it comes, and its exit status;
Ctrl-C detaches. --wait: its exit status. --kill: a signal (default TERM);
it ends the restarts. --ps: the head's programs. --list: the nodes. --top:
kwtop.
`;

/** What kwrun uses of the guest besides its process. */
export interface HeadGuest {
	/** Runs a program in the guest (one of its architecture that no node runs). */
	spawn(file: string, args: readonly string[], opts: PipeOptions): Promise<Subprocess>;
	/** This guest's round trips to the nodes, ms by name (kwrun --place). */
	rtt(): Promise<Record<string, number>>;
}

/** kwrun's command line with a head: what to do, or why not (`status` 2: a usage error, 1: a bad value). */
export type KwrunHeadArgs =
	| { op: "help" | "list" | "ps" }
	| { op: "top"; args: string[] }
	| { op: "attach"; id: number; noStdin: boolean }
	| { op: "wait"; id: number }
	| { op: "kill"; id: number; signo: number }
	| { op: "run"; on?: string; noStdin: boolean; detach: boolean; why: boolean; placeOnly: boolean; restart?: KwHeadRestart; want: KwHeadPlace; args: string[] }
	| { op: "error"; status: 1 | 2; text: string };

export function parseKwrunHead(argv: readonly string[]): KwrunHeadArgs {
	const args = [...argv];
	let on: string | undefined;
	let noStdin = false, detach = false, why = false, placeOnly = false;
	let restart: KwHeadRestart | undefined;
	const want: KwHeadPlace = {};
	const bad = (text: string, status: 1 | 2 = 1): KwrunHeadArgs => ({ op: "error", status, text: `${text}\n` });
	const id = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : undefined);
	while (args.length) {
		const a = args[0]!;
		if (a === "--") {
			args.shift();
			break;
		}
		if (a === "-h" || a === "--help") return { op: "help" };
		if (a === "--list") return { op: "list" };
		if (a === "--ps") return { op: "ps" };
		if (a === "--top") return { op: "top", args: args.slice(1) };
		if (a === "--attach" || a === "--wait" || a === "--kill") {
			const n = id(args[1]);
			if (n === undefined) return bad(`kwrun: a program id, not ${JSON.stringify(args[1] ?? "")}`);
			if (a === "--attach") return { op: "attach", id: n, noStdin };
			if (a === "--wait") return { op: "wait", id: n };
			const signo = signalNumber(args[2] ?? "TERM");
			return signo === undefined ? bad(`kwrun: unknown signal ${args[2]}`) : { op: "kill", id: n, signo };
		}
		let value: string | undefined;
		const takes = ["--on", "--cores", "--label", "--restart"].find((o) => a === o || a.startsWith(`${o}=`));
		if (takes) {
			value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args.splice(1, 1)[0];
			if (value === undefined) return bad(`kwrun: ${a} needs a value`);
		}
		if (a === "-n") noStdin = true;
		else if (a === "-d" || a === "--detach") detach = true;
		else if (a === "--why") why = true;
		else if (a === "--place") placeOnly = true;
		else if (a === "--gpu") want.gpu = true;
		else if (a === "--io") want.io = true;
		else if (takes === "--on") on = value;
		else if (takes === "--cores") {
			want.cores = Number(value);
			if (!(want.cores >= 1)) return bad("kwrun: --cores N, at least 1", 2);
		} else if (takes === "--label") {
			const kv = /^([^=]+)=(.*)$/.exec(value!);
			if (!kv) return bad("kwrun: --label KEY=VALUE", 2);
			(want.labels ??= {})[kv[1]!] = kv[2]!;
		} else if (takes === "--restart") {
			if (value !== "on-failure" && value !== "always" && value !== "no") return bad("kwrun: --restart on-failure|always|no", 2);
			restart = value === "no" ? undefined : value;
		} else if (a.startsWith("-")) return bad(`kwrun: unknown option ${a}\n${KWRUN_USAGE}`, 2);
		else break;
		args.shift();
	}
	if (!placeOnly && !args.length) return { op: "error", status: 2, text: KWRUN_USAGE };
	if (args[0] && args[0].replace(/.*\//, "") === "kwapp") want.gpu = true;
	return { op: "run", ...(on === undefined ? {} : { on }), noStdin, detach: detach || !!restart, why, placeOnly, ...(restart ? { restart } : {}), want, args };
}

/** The guest's `kwrun` with a head (node/head/README.md). */
export function kwrunHeadCommand(link: HeadLink, guest: HeadGuest): HostCommand {
	const run = async (c: HostCommandContext): Promise<HostCommandResult> => {
		const o = parseKwrunHead(c.args);
		switch (o.op) {
		case "help": return KWRUN_USAGE;
		case "error": return say(c, o.text).then(() => o.status);
		case "list": return listNodes(await (await link.connection()).nodes());
		case "ps": return listPrograms(await (await link.connection()).ps());
		case "top": return kwtop(c, link, o.args);
		case "attach": return attach(c, await link.connection(), o.id, o.noStdin);
		case "wait": return status(c, await (await link.connection()).wait(o.id));
		case "kill":
			await (await link.connection()).signal(o.id, o.signo);
			return 0;
		}
		if (o.placeOnly) {
			const p = await (await link.connection()).place(o.args.length ? o.args : undefined, c.cwd, { PATH: EXEC_PATH }, { ...o.want, clientRtt: await guest.rtt() });
			if (o.why) await say(c, placementText(p));
			if (!p.node) throw new Error(p.local ? `kwrun: ${p.local} is an aarch64 program: no node runs it` : `kwrun: no node fits: ${p.candidates.map((x) => `${x.node}: ${x.note}`).join("; ")}`);
			return `${p.node}\n`;
		}
		const { env, cwd, mkcwd } = execPlace(c);
		const tty = !o.detach && c.isTTY.stdin && c.isTTY.stdout;
		const req = {
			...(o.on === undefined ? { place: o.want } : { node: o.on }), argv: o.args, env, cwd, mkcwd, tty,
			// Without a terminal they are 0, which the node refuses: its default then.
			...(tty && c.cols && c.rows ? { cols: c.cols, rows: c.rows } : {}),
			...(o.restart ? { restart: o.restart } : {}),
		};
		const head = await link.connection();
		if (o.detach) {
			const s = await head.start({ ...req, detach: true });
			if (o.why && s.placement) await say(c, placementText(s.placement));
			if (s.local) throw new Error(`kwrun: ${s.local} is an aarch64 program that no node runs: run it without --detach (in the guest)`);
			return `${s.program!.id}\n`;
		}
		const out = output(c);
		let s;
		try {
			s = await head.start({ ...req, stdin: !o.noStdin }, out.io);
		} catch (e) {
			out.release();
			throw e;
		}
		// (before its output, which comes in the messages after the answer)
		if (o.why && s.placement) out.io.output(2, new TextEncoder().encode(placementText(s.placement)));
		if (!s.program) {
			out.finish(new Error("runs here"));
			await out.done;
			out.release();
			return runHere(c, guest, o.args, o.noStdin);
		}
		const p = s.program;
		// Killing kwrun (Ctrl-C without a terminal) hangs the program up, as without a head; also if it went during the start.
		const unhook = onAbort(c, () => void head.hangup(p.id).catch(() => {}));
		const stdin = o.noStdin ? undefined : feed(c, head, p.id);
		let end;
		try {
			end = await out.done;
		} finally {
			unhook();
			stdin?.stop();
			out.release();
		}
		// (status() writes to stderr: after the output's writers are released)
		return status(c, end);
	};
	// The head's refusals (no node fits, no such program) and kwrun's own: a line, not a host error.
	return (c) => run(c).catch(async (e: unknown) => {
		if (!(e instanceof KwHeadError) && !(e instanceof Error && e.message.startsWith("kwrun: "))) throw e;
		await say(c, `${e instanceof KwHeadError ? "kwrun: " : ""}${e.message}\n`);
		return 1;
	});
}

/** An aarch64 program that no node runs: in the guest, as this user, here, with kwrun's stdio (pipes). */
async function runHere(c: HostCommandContext, guest: HeadGuest, argv: readonly string[], noStdin: boolean): Promise<HostCommandResult> {
	const p = await guest.spawn(argv[0]!, argv.slice(1), { pty: false, cwd: c.cwd, user: c.uid, env: { ...c.env } });
	const unhook = onAbort(c, () => void p.close());
	const input = new AbortController();
	try {
		if (noStdin) await p.stdin.close().catch(() => {});
		else void c.stdin.pipeTo(p.stdin, { signal: input.signal }).catch(() => {});
		await Promise.all([p.stdout.pipeTo(c.stdout, { preventClose: true }), p.stderr.pipeTo(c.stderr, { preventClose: true })]).catch(() => {});
		const end = await p.ended;
		if (end.type === "exit") return end.code;
		if (end.type === "signal") return signalResult(end.signal);
		return 255;
	} finally {
		input.abort();
		unhook();
	}
}

/** --why: the choice, then each node with its score and terms, or why it cannot run the program. */
function placementText(p: KwHeadPlacement): string {
	const head = p.node ? `kwrun: on ${p.node}` : p.local ? `kwrun: here, in the guest (${p.local} is aarch64; no node runs it)` : "kwrun: no node fits";
	const rows = p.candidates.map((x) => [x.node, x.score === undefined ? "-" : String(x.score),
		x.terms ? Object.entries(x.terms).map(([k, v]) => `${k} ${v > 0 ? "+" : ""}${v}`).join(" ") : "", x.note]);
	return `${head} (placed in ${p.ms} ms)\n${table([["NODE", "SCORE", "TERMS", "WHY"], ...rows]).replace(/^/gm, "  ")}`;
}

/** The guest process's stdout and stderr as a KwHeadIo, written in order. */
function output(c: HostCommandContext) {
	const out = c.stdout.getWriter(), err = c.stderr.getWriter();
	let chain = Promise.resolve();
	let finish!: (r: KwHeadProgram | Error) => void;
	const ended = new Promise<KwHeadProgram | Error>((r) => (finish = r));
	const io: KwHeadIo = {
		output: (stream, data) => void (chain = chain.then(() => (stream === 2 ? err : out).write(data)).catch(() => {})),
		done: finish,
	};
	return {
		io,
		finish,
		/** The end, once its output went to the guest. */
		done: ended.then(async (r) => {
			await chain;
			return r;
		}),
		release() {
			out.releaseLock();
			err.releaseLock();
		},
	};
}

/**
 * The guest's stdin to program `id`, then its end; stop() ends the reading
 * (the program ended: what is typed next is the shell's).
 */
function feed(c: HostCommandContext, head: KwHead, id: number): { stop(): void } {
	const reader = c.stdin.getReader();
	void (async () => {
		for (let r = await reader.read(); !r.done; r = await reader.read()) {
			if (head.closed) return;
			head.stdin(id, r.value);
			while (head.buffered > 1 << 20 && !head.closed) await new Promise((t) => setTimeout(t, 10));
		}
		head.eof(id);
	})().catch(() => {});
	return {
		stop() {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		},
	};
}

/** `kwrun --attach ID`: its kept output, then as it comes; Ctrl-C detaches (it runs on). */
async function attach(c: HostCommandContext, head: KwHead, id: number, noStdin: boolean): Promise<HostCommandResult> {
	const out = output(c);
	const unhook = onAbort(c, () => {
		out.finish(new Error("detached"));
		void head.detach(id).catch(() => {});
	});
	let stdin: { stop(): void } | undefined;
	let end;
	try {
		const a = await head.attach(id, out.io);
		// (before the kept output, which comes in the messages after the answer)
		if (a.dropped) out.io.output(2, new TextEncoder().encode(`kwrun: the first ${a.dropped} bytes of its output are no longer kept\n`));
		if (a.program.state === "running" && a.program.stdin && !noStdin) stdin = feed(c, head, id);
		end = await out.done;
	} finally {
		unhook();
		stdin?.stop();
		out.release();
	}
	return status(c, end);
}

/** A program's end as kwrun's: its exit status, or death by its signal; failed and lost say why on stderr. */
async function status(c: HostCommandContext, r: KwHeadProgram | Error): Promise<HostCommandResult> {
	if (r instanceof Error) throw r;
	if (r.state === "exited") return r.code!;
	if (r.state === "killed") return signalResult(r.code!);
	if (r.state === "running" || r.state === "restarting") return 0;
	await say(c, `kwrun: program ${r.id} ${r.state}${r.error ? `: ${r.error}` : ""}\n`);
	return 255;
}

/** `kwrun --list`: the head's nodes and what they have free. */
function listNodes(nodes: readonly KwHeadNode[]): string {
	const rows = [["NAME", "STATE", "ARCH", "CORES FREE", "RAM FREE", "GPU", "EXEC", "RTT"]];
	for (const n of nodes) {
		rows.push([n.name, n.up ? "up" : `down: ${n.error ?? ""}`, n.arch || "-", n.up ? `${n.coresFree}/${n.cores}` : "-", n.up ? `${gib(n.ramFree)}/${gib(n.ramBytes)}` : "-",
			[n.gpuVk && "Vulkan", n.gpuGl && "GL"].filter(Boolean).join("+") || "-", n.exec ? "yes" : "no", n.rttMs === undefined ? "-" : `${n.rttMs} ms`]);
	}
	return table(rows);
}

/** `kwrun --ps`: the head's programs, the oldest first. UPTIME: the current run's (or how long the last one ran). */
function listPrograms(programs: readonly KwHeadProgram[]): string {
	const rows = [["ID", "NODE", "STATE", "RESTARTS", "UPTIME", "STARTED", "OUTPUT", "COMMAND"]];
	const now = Date.now();
	for (const p of programs) {
		const restarts = p.restart ? `${p.restarts ?? 0} (${p.restart})` : String(p.restarts ?? 0);
		const uptime = p.state === "restarting" ? "-" : age((p.ended ?? now) - (p.run ?? p.started));
		rows.push([String(p.id), p.node, programState(p, now), restarts, uptime, `${age(now - p.started)} ago`, String(p.output), p.argv.join(" ").slice(0, 60)]);
	}
	return table(rows);
}
