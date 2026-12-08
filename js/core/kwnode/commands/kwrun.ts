// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `kwrun` without a head (node/README.md, Remote execution): a
// program runs natively on a node that offers exec, on an EXEC stream,
// with the guest process's stdio and its terminal when stdin and stdout
// are one. The guest process's HUP, INT (Ctrl-C), QUIT and TERM go to the
// program as EXEC signals, as ssh passes them on; when the guest process
// goes (SIGKILL) the stream closes and the node hangs the program up. The
// stream is closed on every path, and stdin is read only while the program
// runs.

import type { HostCommand, HostCommandContext, HostCommandResult } from "../../commands.ts";
import type { KwNode } from "../../kwnode.ts";
import { EXEC_EOF, EXEC_SIGNAL, EXEC_STDIN, execMessage, execOnNode, execRequest, readExec } from "../exec.ts";
import { execPlace, execResult, onAbort, signalNumber, table, usage } from "./common.ts";

const KWRUN_USAGE = `usage: kwrun [-n] [--on NODE] [--] CMD [ARGS...]
       kwrun --list
Runs CMD natively on a kwnode that offers exec (the first, or NODE), in /kw:
the current directory if it is under /kw, else /kw/home/USER (made if it is
missing). -n: stdin
from /dev/null (as ssh -n; kwrun reads stdin otherwise, a terminal's too).
`;

/** kwrun's command line: the node asked for, -n, the program; or what to answer at once. */
export function parseKwrun(argv: readonly string[]): { on?: string; noStdin: boolean; args: string[] } | { list: true } | { help: true } | { error: string } {
	const args = [...argv];
	let on: string | undefined;
	let noStdin = false;
	while (args.length) {
		const a = args[0]!;
		if (a === "--") {
			args.shift();
			break;
		}
		if (a === "--list") return { list: true };
		if (a === "-h" || a === "--help") return { help: true };
		if (a === "-n") noStdin = true;
		else if (a === "--on" && args.length > 1) on = args.splice(1, 1)[0];
		else if (a.startsWith("--on=")) on = a.slice(5);
		else if (a.startsWith("-")) return { error: `kwrun: unknown option ${a}\n${KWRUN_USAGE}` };
		else break;
		args.shift();
	}
	if (!args.length) return { error: KWRUN_USAGE };
	return { ...(on === undefined ? {} : { on }), noStdin, args };
}

/**
 * A guest program's directory on `node`: one outside /kw runs in the
 * user's home there, made once per node (`homes`: the tree has
 * /kw/home/user alone at first).
 */
export async function execCwd(c: HostCommandContext, node: KwNode, homes: Map<KwNode, Set<string>>): Promise<{ env: Record<string, string>; cwd: string }> {
	const { env, cwd, mkcwd } = execPlace(c);
	if (mkcwd && !homes.get(node)?.has(cwd)) {
		// Relative to /kw: a macOS node maps the cwd to the volume's directory, not the arguments.
		await execOnNode(node, ["mkdir", "-p", cwd.slice("/kw/".length)], "/kw");
		homes.set(node, (homes.get(node) ?? new Set()).add(cwd));
	}
	return { env, cwd };
}

export function kwrunCommand(nodes: readonly KwNode[]): HostCommand {
	const homes = new Map<KwNode, Set<string>>();
	return async (c): Promise<HostCommandResult> => {
		const o = parseKwrun(c.args);
		if ("list" in o) return listNodes(nodes);
		if ("help" in o) return KWRUN_USAGE;
		if ("error" in o) return usage(c, o.error);
		const node = o.on === undefined ? nodes.find((n) => n.offer.exec) : nodes.find((n) => n.offer.name === o.on);
		if (!node) throw new Error(o.on === undefined ? "no kwnode runs programs" : `no kwnode named ${o.on} (kwrun --list)`);
		if (!node.offer.exec) throw new Error(`kwnode ${o.on} does not run programs (exec = true in its kwnode.toml)`);
		const { env, cwd } = await execCwd(c, node, homes);
		const tty = c.isTTY.stdin && c.isTTY.stdout;
		const s = await node.openStream("exec", execRequest({
			argv: o.args, env, cwd, tty,
			// Without a terminal they are 0, which the node refuses: its default then.
			...(c.cols && c.rows ? { cols: c.cols, rows: c.rows } : {}),
		}));
		const unhook = onAbort(c, () => s.close());
		const w = s.writable.getWriter();
		// Ctrl-C, kill: to the program (its process group), which decides, as over ssh.
		const unsignal = c.onSignal?.((name) => {
			const n = signalNumber(name);
			if (n) void w.write(execMessage(EXEC_SIGNAL, Uint8Array.of(n))).catch(() => {});
		});
		const out = c.stdout.getWriter(), err = c.stderr.getWriter();
		const stdin = c.stdin.getReader();
		try {
			// Gone during the open: the stream is closed (the node hangs the program up).
			if (c.signal.aborted) return 255;
			void (async () => {
				if (!o.noStdin) for (let r = await stdin.read(); !r.done; r = await stdin.read()) await w.write(execMessage(EXEC_STDIN, r.value));
				await w.write(execMessage(EXEC_EOF));
			})().catch(() => {});
			return await execResult(await readExec(s.readable, { stdout: (b) => out.write(b), stderr: (b) => err.write(b) }), (line) => err.write(line));
		} finally {
			unhook();
			unsignal?.();
			// The program ended: stdin is no longer read (what is typed next is the shell's).
			void stdin.cancel().catch(() => {});
			stdin.releaseLock();
			out.releaseLock();
			err.releaseLock();
			s.close();
		}
	};
}

/** `kwrun --list`: the nodes, what they have free and offer. */
function listNodes(nodes: readonly KwNode[]): string {
	const rows = [["NAME", "ARCH", "CORES", "RAM", "GPU", "EXEC", "SERVICES"]];
	for (const n of nodes) {
		const o = n.offer;
		rows.push([o.name, o.arch, String(o.cores), `${(o.ramBytes / 2 ** 30).toFixed(1)} GiB`,
			[o.gpuVk && "Vulkan", o.gpuGl && "GL", o.gpuSmi && "smi"].filter(Boolean).join("+") || "-", o.exec ? "yes" : "no", o.services ? "yes" : "no"]);
	}
	return table(rows);
}
