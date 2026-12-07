// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `kwapp` (node/README.md, Native GPU apps): node/kwapp on a
// node that offers exec with its GPU, through openApp() (app.ts) on this
// thread, the session handed to createKernel's onApp, which shows it.
// Without one it fails at once: nothing would show the app. Its status is
// the program's; the guest process going (Ctrl-C) ends the app (143).

import type { HostCommand, HostCommandResult } from "../../commands.ts";
import type { KwNode } from "../../kwnode.ts";
import { openApp, type AppOpener, type AppOptions } from "../app.ts";
import { onAbort, say, usage } from "./common.ts";
import { execCwd } from "./kwrun.ts";

const KWAPP_USAGE = `usage: kwapp [--on NODE] [--size WxH] [--fps N] [--codec h264|hevc] [--bitrate MBIT] [--] CMD [ARGS...]
Runs CMD natively on a kwnode's GPU (the first that offers it, or NODE) in a
headless X server, in /kw as kwrun does, and shows its screen in a window of
the page's desktop (default 1920x1080 at 120 fps, H.264, 30 Mbit/s at most).
Its exit status is CMD's; Ctrl-C or closing the window stops CMD (143).
`;

type StreamOptions = Pick<AppOptions, "size" | "fps" | "codec" | "bitrate">;

/** kwapp's command line: the node, the stream's options and the program; or what to answer at once. */
export function parseKwapp(argv: readonly string[]): { on?: string; stream: StreamOptions; args: string[] } | { help: true } | { error: string } {
	const args = [...argv];
	let on: string | undefined;
	const stream: StreamOptions = {};
	while (args.length) {
		const a = args[0]!;
		if (a === "--") {
			args.shift();
			break;
		}
		if (a === "-h" || a === "--help") return { help: true };
		if (!a.startsWith("-")) break;
		const eq = a.indexOf("=");
		const name = eq < 0 ? a : a.slice(0, eq);
		const v = eq < 0 ? args.splice(1, 1)[0] : a.slice(eq + 1);
		const bad = (what: string) => ({ error: `kwapp: ${name}: ${what}\n${KWAPP_USAGE}` });
		if (name !== "--on" && name !== "--size" && name !== "--fps" && name !== "--codec" && name !== "--bitrate") return { error: `kwapp: unknown option ${a}\n${KWAPP_USAGE}` };
		if (v === undefined) return bad("a value is missing");
		if (name === "--on") on = v;
		else if (name === "--size") {
			if (!/^[1-9]\d*x[1-9]\d*$/.test(v)) return bad(`${v} is not WxH`);
			stream.size = v;
		} else if (name === "--fps") {
			stream.fps = Number(v);
			if (!Number.isInteger(stream.fps) || stream.fps < 1) return bad(`${v} is not a frame rate`);
		} else if (name === "--codec") {
			if (v !== "h264" && v !== "hevc") return bad(`${v} is not h264 or hevc`);
			stream.codec = v;
		} else {
			stream.bitrate = Number(v);
			if (!(stream.bitrate > 0)) return bad(`${v} is not Mbit/s`);
		}
		args.shift();
	}
	if (!args.length) return { error: KWAPP_USAGE };
	return { ...(on === undefined ? {} : { on }), stream, args };
}

export function kwappCommand(nodes: readonly KwNode[], open: AppOpener | undefined): HostCommand {
	const homes = new Map<KwNode, Set<string>>();
	return async (c): Promise<HostCommandResult> => {
		const o = parseKwapp(c.args);
		if ("help" in o) return KWAPP_USAGE;
		if ("error" in o) return usage(c, o.error);
		if (!open) {
			await say(c, "kwapp: nothing here shows its window (the page's desktop does; createKernel's onApp)\n");
			return 1;
		}
		const node = o.on === undefined ? nodes.find((n) => n.offer.execGpu) : nodes.find((n) => n.offer.name === o.on);
		if (!node) throw new Error(o.on === undefined ? "no kwnode runs programs on its GPU" : `no kwnode named ${o.on} (kwrun --list)`);
		if (!node.offer.execGpu) throw new Error(`kwnode ${o.on} does not run programs on its GPU (exec = true and gpu = true in its kwnode.toml)`);
		const { env, cwd } = await execCwd(c, node, homes);
		const app = await openApp(node, { argv: o.args, env, cwd, ...o.stream });
		const err = c.stderr.getWriter();
		app.onStderr = (b) => void err.write(b).catch(() => {});
		const unhook = onAbort(c, () => app.close());
		try {
			try {
				open(app, { argv: o.args, node: node.offer.name });
			} catch (e) {
				app.close();
				await err.write(`kwapp: no window: ${(e as Error).message}\n`);
			}
			const r = await app.exit;
			if ("status" in r) return r.status;
			await err.write(`kwapp: ${r.error}\n`);
			return 255;
		} finally {
			unhook();
			err.releaseLock();
		}
	};
}
