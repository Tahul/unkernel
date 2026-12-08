// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's `kwmac` (node/README.md, macOS apps): a macOS node's apps and
// simulators on the session its embedder shows (display.ts NodeDisplay;
// the page's desktop, createKernel's onNodeDisplay), offered when a node
// has OFFER bit 12. `open` launches an app there (a bundle id, an .app
// path, or a name from `kwmac apps`), `-W` waits for its exit (Ctrl-C asks
// it to quit); `apps` and `sims` list; `sim` shows a simulator; `quit`
// asks an app to quit. Without a session (the CLI) it says so and exits 1.

import type { HostCommand, HostCommandResult } from "../../commands.ts";
import { wantDisplay, type DisplayApp, type NodeDisplay } from "../display.ts";
import { onAbort, say, table, usage } from "./common.ts";

const KWMAC_USAGE = `usage: kwmac [--on NODE] open [-W] [--join] APP [ARGS...]
       kwmac [--on NODE] apps
       kwmac [--on NODE] quit APP|PID
       kwmac [--on NODE] sims
       kwmac [--on NODE] sim [--boot] UDID|NAME
Runs macOS apps and simulators on a macOS kwnode (the first that shows
apps, or NODE), in windows of the page's desktop. APP: a bundle id
(com.apple.Safari), an .app path, or a name kwmac apps lists. -W: wait for
the app's exit (Ctrl-C asks it to quit). --join: an app running elsewhere
on the Mac moves its windows here.
`;

export type KwmacArgs =
	| { on?: string; cmd: "open"; app: string; args: string[]; wait: boolean; join: boolean }
	| { on?: string; cmd: "apps" }
	| { on?: string; cmd: "sims" }
	| { on?: string; cmd: "quit"; app: string }
	| { on?: string; cmd: "sim"; sim: string; boot: boolean };

/** kwmac's command line, or what to answer at once. */
export function parseKwmac(argv: readonly string[]): KwmacArgs | { help: true } | { error: string } {
	const a = [...argv];
	let on: string | undefined;
	const bad = (why: string) => ({ error: `kwmac: ${why}\n${KWMAC_USAGE}` });
	while (a[0]?.startsWith("-")) {
		const x = a.shift()!;
		if (x === "-h" || x === "--help") return { help: true };
		if (x === "--on") {
			on = a.shift();
			if (on === undefined) return bad("--on: a value is missing");
		} else if (x.startsWith("--on=")) on = x.slice(5);
		else return bad(`unknown option ${x}`);
	}
	const at = on === undefined ? {} : { on };
	const cmd = a.shift();
	if (cmd === "apps" || cmd === "sims") return a.length ? bad(`${cmd} takes no arguments`) : { ...at, cmd };
	if (cmd === "open") {
		let wait = false, join = false;
		while (a[0]?.startsWith("-")) {
			const x = a.shift()!;
			if (x === "-W" || x === "--wait") wait = true;
			else if (x === "--join") join = true;
			else if (x === "-a") continue; // open -a APP, as macOS's open
			else if (x === "--") break;
			else return bad(`open: unknown option ${x}`);
		}
		const app = a.shift();
		if (!app) return bad("open: which app?");
		return { ...at, cmd, app, args: a, wait, join };
	}
	if (cmd === "quit") return a.length === 1 ? { ...at, cmd, app: a[0]! } : bad("quit: one app or pid");
	if (cmd === "sim") {
		const boot = a[0] === "--boot";
		if (boot) a.shift();
		return a.length === 1 ? { ...at, cmd, sim: a[0]!, boot } : bad("sim: one simulator");
	}
	return cmd === undefined ? { error: KWMAC_USAGE } : bad(`unknown command ${cmd}`);
}

/** An app by what the user typed: an .app path or a bundle id as they are, else a name (or bundle id) in the Mac's list. */
export function resolveApp(app: string, apps: readonly DisplayApp[]): string | undefined {
	if (app.includes("/")) return app;
	const l = app.toLowerCase().replace(/\.app$/, "");
	const hit = apps.find((x) => x.bundle.toLowerCase() === l) ?? apps.find((x) => x.name.toLowerCase() === l);
	if (hit) return hit.bundle || hit.path;
	return /^[\w-]+(\.[\w-]+)+$/.test(app) && !/\.app$/i.test(app) ? app : undefined;
}

export function kwmacCommand(displays: readonly NodeDisplay[]): HostCommand {
	return async (c): Promise<HostCommandResult> => {
		const o = parseKwmac(c.args);
		if ("help" in o) return KWMAC_USAGE;
		if ("error" in o) return usage(c, o.error);
		const d = o.on === undefined ? displays[0] : displays.find((x) => x.node === o.on);
		if (!d) throw new Error(o.on === undefined ? "no kwnode shows macOS apps" : `no kwnode named ${o.on} shows macOS apps (kwrun --list)`);
		let s;
		try {
			s = await wantDisplay(d);
		} catch (e) {
			await say(c, `kwmac: ${(e as Error).message}\n`);
			return 1;
		}
		if (o.cmd === "apps") {
			const apps = await s.apps();
			return table([["NAME", "BUNDLE", "RUNNING"], ...apps.map((x) => [x.name, x.bundle, x.running ? "yes" : ""])]);
		}
		if (o.cmd === "sims") {
			const sims = await s.sims();
			return table([["NAME", "UDID", "RUNTIME", "STATE"], ...sims.map((x) => [x.name, x.udid, x.runtime, x.state])]);
		}
		if (o.cmd === "sim") {
			const sims = await s.sims();
			const l = o.sim.toLowerCase();
			const sim = sims.find((x) => x.udid.toLowerCase() === l) ?? sims.find((x) => x.name.toLowerCase() === l);
			if (!sim) throw new Error(`no simulator ${o.sim} (kwmac sims)`);
			const w = await s.simOpen(sim.udid, o.boot || sim.state !== "Booted");
			return `${w.title || sim.name}: ${w.width}x${w.height} points\n`;
		}
		if (o.cmd === "quit") {
			let pid = /^\d+$/.test(o.app) ? Number(o.app) : NaN;
			if (Number.isNaN(pid)) {
				// The windows say which pid an app has.
				const bundle = resolveApp(o.app, await s.apps());
				const win = s.windows.find((x) => x.bundle === bundle || x.app.toLowerCase() === o.app.toLowerCase());
				if (!win) throw new Error(`${o.app} has no window here`);
				pid = win.pid;
			}
			s.quitApp(pid);
			return 0;
		}
		const app = resolveApp(o.app, o.app.includes("/") ? [] : await s.apps());
		if (!app) throw new Error(`no app named ${o.app} on kwnode ${d.node} (kwmac apps)`);
		const run = await s.launch(app, { args: o.args, join: o.join });
		if (!o.wait) return 0;
		const unhook = onAbort(c, () => s.quitApp(run.pid));
		try {
			await s.exited(run.pid);
			return 0;
		} catch (e) {
			await say(c, `kwmac: ${(e as Error).message}\n`);
			return 255;
		} finally {
			unhook();
		}
	};
}
