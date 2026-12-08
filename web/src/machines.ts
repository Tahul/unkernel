// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The machines (the menus' Machines section; components/Machine.tsx is a
// machine's window): every kwnode (node/README.md) this page knows, found
// by itself where it can, each an openable app in the launchers.
// - Where they come from: the head (head=, saved only: a kwhead's URL with
//   its token; node/head/README.md), whose `nodes` lists every machine it
//   keeps with its client URL and token, so they appear with nothing to
//   type; and machines added by URL and token (node=, the former Settings
//   list). The tab's own Tailscale node (tailscale.ts) offers more: a
//   tailnet peer whose port 7443 answers a hello without a token with
//   kwnode's "token" error has a kwnode there (Add a machine asks for its
//   token once).
// - What each one is: probed on a connection of its own every PROBE_MS
//   while the page is visible (its offer: name, OS and CPU, cores, memory,
//   GPU, DISPLAY streams, the executor), closed at once: online, offline
//   (it does not answer: when it was last seen), or refused (a bad token, an
//   origin it does not allow). Its kind for its icon: a Mac (it shows apps
//   or runs cores on the CPU itself), a GPU machine, a Linux server, the head.
// - What this load uses of it: node='s lines for added ones ("URL [CORES]
//   [gpu]"), machineuse= for the head's ("NAME [CORES] [gpu]"; none: no
//   cores, no GPU: a machine found is not taken until asked). Every machine
//   joins the boot as a node (its apps, volumes, kwrun and Docker); its cores
//   and GPU as its use says. A change is saved at once and applies at the
//   next boot (rebootPending()).
// - The menus: a `top` group "Machines" (one page app per machine, its icon
//   by kind with a status dot, then Add a machine), and per machine a group
//   without a category (apps/types.ts) of its apps as openables ("Xcode on
//   studio": a Mac's applications and simulators, read without a session,
//   display.ts displayLists(); a GPU machine's graphical programs, `kwapp
//   --list`), found in All Applications and search, pinnable.
// Tokens never show: nodeHost() and redactTokens() (nodes.ts) for anything
// said of a URL.

import { useSyncExternalStore } from "react";
import { defineGroup, type AppIcon, type PageApp } from "./apps/types.ts";
import type { Config } from "./config.ts";
import { loadSettings, saveSettings } from "./config.ts";
import { KW } from "./kw.ts";
import { openAppWindow } from "./kwapps.ts";
import { isMacNode, macOpen, macOpenSim } from "./macapps.ts";
import { formatNodes, joinNodeUrl, nodeBlocker, nodeHost, parseNodes, redactTokens, splitNodeUrl, type NodeEntry, type NodeUse } from "./nodes.ts";
import { displayLists, execOutput, KwHead, KwNode, openApp, type DisplayApp, type DisplaySim, type KwHeadNode, type KwNodeOffer } from "./sdk.ts";
import { ui$ } from "./store.ts";
import { desktop } from "./wm.ts";

export type MachineKind = "mac" | "gpu" | "linux" | "head";
export type MachineState = "checking" | "online" | "offline" | "refused";

/** What this load uses of a machine: its cores ("": all it has free; "0": none) and its GPU. */
export interface MachineUse { cores: string; gpu: boolean }

export interface Machine {
	/** Stable: "head" for the head; else the machine's name (its offer's, or the head's), else its host. */
	id: string;
	name: string;
	kind: MachineKind;
	/** How it was found: the head lists it, or it was added by URL. */
	source: "head" | "direct";
	/** Its URL with its token (never shown); host: what is shown of it. */
	url: string;
	host: string;
	state: MachineState;
	/** Why it is offline or refused (tokens redacted). */
	error?: string;
	offer?: KwNodeOffer;
	/** What the head says of it (its load, traffic, when it last answered). */
	head?: KwHeadNode;
	use: MachineUse;
	/** When it last answered here (ms since the epoch). */
	seen?: number;
	/** Its apps (Apps tab, menus): undefined until read. */
	apps?: MachineApp[];
	sims?: DisplaySim[];
}

/** One of a machine's apps: a Mac's application (bundle), a Linux machine's program (argv). */
export interface MachineApp {
	id: string;
	name: string;
	/** A data: URL, or "". */
	icon: string;
	bundle?: string;
	argv?: string[];
	running?: boolean;
}

/** A tailnet peer with a kwnode on port 7443, not one of the machines yet. */
export interface MachineOffer { name: string; address: string; url: string }

export interface MachinesState {
	list: Machine[];
	offers: MachineOffer[];
	/** The head's own state (absent: no head). */
	head?: { url: string; host: string; name: string; state: MachineState; error?: string };
}

const PROBE_MS = 15_000;
/** How long a machine has to list its apps (a Mac's icons are a few MB). */
const APPS_MS = 20_000;
const TOKEN_ERROR = 2;

let state: MachinesState = { list: [], offers: [] };
const listeners = new Set<() => void>();
const set = (s: MachinesState) => {
	state = s;
	for (const f of listeners) f();
	syncMenu();
};
export const machines$ = {
	get: () => state,
	subscribe: (f: () => void) => { listeners.add(f); return () => listeners.delete(f); },
};
export const useMachines = (): MachinesState => useSyncExternalStore(machines$.subscribe, machines$.get);
export const machineById = (id: string): Machine | undefined => state.list.find((m) => m.id === id);

// ---- what is saved, and what this load uses -------------------------------------------

/** machineuse=: "NAME [CORES] [gpu]" per line. */
function parseUses(v: string): Map<string, MachineUse> {
	const out = new Map<string, MachineUse>();
	for (const l of v.split("\n").map((x) => x.trim()).filter(Boolean)) {
		const [name = "", ...rest] = l.split(/\s+/);
		out.set(name, { cores: rest.find((t) => /^\d+$/.test(t)) ?? "0", gpu: rest.includes("gpu") });
	}
	return out;
}
const formatUses = (m: Map<string, MachineUse>): string => [...m].map(([n, u]) => [n, u.cores === "" ? "" : u.cores, u.gpu ? "gpu" : ""].filter(Boolean).join(" ")).join("\n");
const NO_USE: MachineUse = { cores: "0", gpu: false };

/** The options as the next boot will take them (the Settings form's, else what is saved). */
type Saved = { node: string; head: string; machineuse: string; voloff: string };
function options(): Saved {
	const o = ui$().get().options;
	return { node: o.node, head: o.head, machineuse: o.machineuse, voloff: o.voloff };
}

/** Saves `patch` (node=, head=, machineuse=, voloff=) for the next boot: the form's options and localStorage. */
function save(patch: Partial<Saved>): void {
	for (const [k, v] of Object.entries(patch)) KW.ui?.setOption(k as keyof Saved, v);
	const s = loadSettings();
	for (const [k, v] of Object.entries(patch)) {
		if (v) s[k] = v;
		else delete s[k];
	}
	saveSettings(s);
	rebuild();
}

/** Whether what is saved differs from what this load booted with (a reboot applies it). */
export function rebootPending(): boolean {
	const c = KW.config, o = options();
	return !!c && (formatNodes(parseNodes(o.node)) !== c.node || o.head.trim() !== c.head || o.machineuse.trim() !== c.machineUse || volOff(o.voloff).join(",") !== [...c.volOff].sort().join(","));
}

const volOff = (v: string): string[] => v.split(",").map((x) => x.trim()).filter(Boolean).sort();

/** Whether volume `node:name` is mounted at the next boot. */
export const volumeOn = (id: string): boolean => !volOff(options().voloff).includes(id);

/** Mounts volume `node:name` at the next boot, or not (voloff=). */
export function setVolume(id: string, on: boolean): void {
	const off = new Set(volOff(options().voloff));
	if (on) off.delete(id);
	else off.add(id);
	save({ voloff: [...off].join(",") });
}

/** The head's machines as this boot's nodes (boot.ts, before it probes them), each as machineuse= says. */
export async function headUses(cfg: Config): Promise<NodeUse[]> {
	const head = await KwHead.connect(cfg.head, { client: "unkernel page" });
	try {
		const uses = parseUses(cfg.machineUse);
		const direct = new Set(cfg.nodes.map((n) => nodeHost(n.url)));
		const listed = await head.nodes();
		// A machine added by URL that the head keeps too: the head's token (the current one), node='s use.
		for (const d of cfg.nodes as { url: string }[]) {
			const h = listed.find((n) => n.up && nodeHost(n.url) === nodeHost(d.url));
			if (h && !nodeBlocker(h.url)) d.url = h.url;
		}
		return listed.filter((n) => n.up && !nodeBlocker(n.url) && !direct.has(nodeHost(n.url))).map((n) => {
			const u = uses.get(n.name) ?? NO_USE;
			// Their cores only on the SMP kernel (as config.ts does for node=).
			const cores = cfg.cpus < 2 ? 0 : u.cores === "" ? undefined : Number(u.cores);
			return { url: n.url, cores, gpu: u.gpu };
		});
	} finally {
		head.close();
	}
}

// ---- edits (the machine windows, Add a machine) ------------------------------------------

/** Adds a machine by URL and token (node=); its use: none until chosen. */
export function addMachine(url: string, token: string): string | null {
	const full = joinNodeUrl(url.trim(), token.trim());
	const why = nodeBlocker(full);
	if (why) return why;
	const list = parseNodes(options().node);
	if (list.some((n) => nodeHost(n.url) === nodeHost(full))) return "it is already a machine";
	save({ node: formatNodes([...list, { url: full, cores: "0", gpu: false }]) });
	return null;
}

/** Sets the head (head=; "" removes it). */
export function setHead(url: string, token: string): string | null {
	if (!url.trim()) { save({ head: "" }); return null; }
	const full = joinNodeUrl(url.trim(), token.trim());
	const why = nodeBlocker(full);
	if (why) return why;
	save({ head: full });
	return null;
}

/** What this load will use of `m` at the next boot. */
export function setUse(m: Machine, use: MachineUse): void {
	if (m.source === "direct") {
		const list = parseNodes(options().node).map((n): NodeEntry => nodeHost(n.url) === m.host ? { url: n.url, cores: use.cores, gpu: use.gpu } : n);
		save({ node: formatNodes(list) });
	} else {
		const uses = parseUses(options().machineuse);
		if (use.cores === "0" && !use.gpu) uses.delete(m.name);
		else uses.set(m.name, use);
		save({ machineuse: formatUses(uses) });
	}
}

/** A new token for an added machine (a refused one). */
export function setToken(m: Machine, token: string): void {
	if (m.id === "head") {
		save({ head: joinNodeUrl(splitNodeUrl(options().head).url, token) });
		return;
	}
	const list = parseNodes(options().node).map((n): NodeEntry => nodeHost(n.url) === m.host ? { ...n, url: joinNodeUrl(splitNodeUrl(n.url).url, token) } : n);
	save({ node: formatNodes(list) });
}

/** Removes an added machine (node=) or the head (head=); a head's machine is the head's, not removable here. */
export function removeMachine(m: Machine): void {
	if (m.id === "head") save({ head: "" });
	else if (m.source === "direct") save({ node: formatNodes(parseNodes(options().node).filter((n) => nodeHost(n.url) !== m.host)) });
}

// ---- finding them ---------------------------------------------------------------------

/** The machines as the options say, keeping what was learnt of each. */
function rebuild(): void {
	const o = options();
	const old = new Map(state.list.map((m) => [m.host, m]));
	const uses = parseUses(o.machineuse);
	const list: Machine[] = [];
	for (const n of parseNodes(o.node)) {
		if (!n.url.trim()) continue;
		const host = nodeHost(n.url), prev = old.get(host);
		list.push({ ...(prev ?? { state: "checking" as const, kind: "linux" as const }), id: prev?.offer?.name ?? host, name: prev?.offer?.name ?? host, source: "direct", url: n.url, host, use: { cores: n.cores, gpu: n.gpu } });
	}
	for (const m of state.list) {
		if (m.source !== "head" || list.some((x) => x.host === m.host)) continue;
		list.push({ ...m, use: uses.get(m.name) ?? NO_USE });
	}
	const head = o.head.trim() ? { url: o.head.trim(), host: nodeHost(o.head), name: state.head?.name ?? nodeHost(o.head), state: state.head?.state ?? ("checking" as const), error: state.head?.error } : undefined;
	set({ list, offers: state.offers.filter((x) => !list.some((m) => m.host === nodeHost(x.url))), ...(head ? { head } : {}) });
}

const kindOf = (o: KwNodeOffer): MachineKind => (o.display || o.executor === "hvf" ? "mac" : o.gpuVk || o.execGpu ? "gpu" : "linux");

/** Probes `m` on a connection of its own (its offer), closed at once. */
async function probe(m: Machine): Promise<Partial<Machine>> {
	let n: KwNode | undefined;
	try {
		n = await KwNode.connect(m.url, { client: "unkernel page (machines)" });
		const offer = n.offer;
		return { offer, name: m.source === "direct" ? offer.name : m.name, kind: kindOf(offer), state: "online", error: undefined, seen: Date.now() };
	} catch (e) {
		const err = e as Error & { code?: number };
		return { state: err.code === TOKEN_ERROR ? "refused" : "offline", error: redactTokens(err.message) };
	} finally {
		n?.close();
	}
}

/** The head's machines (and its own state). */
async function headList(): Promise<void> {
	const h = state.head;
	if (!h) return;
	let head: KwHead | undefined;
	try {
		head = await KwHead.connect(h.url, { client: "unkernel page (machines)" });
		const nodes = await head.nodes();
		const uses = parseUses(options().machineuse);
		const list = state.list.filter((m) => m.source === "direct" || nodes.some((n) => nodeHost(n.url) === m.host));
		for (const n of nodes) {
			const host = nodeHost(n.url);
			const direct = list.findIndex((m) => m.host === host && m.source === "direct");
			// Added by URL and kept by the head: reached with the head's token (the current one).
			if (direct >= 0) {
				list[direct] = { ...list[direct]!, url: n.url, head: n };
				continue;
			}
			const prev = list.find((m) => m.host === host);
			const next: Machine = {
				...(prev ?? { state: "checking" as const, kind: (n.execGpu || n.gpuVk ? "gpu" : "linux") as MachineKind }),
				id: n.name, name: n.name, source: "head", url: n.url, host, head: n, use: uses.get(n.name) ?? NO_USE,
				...(n.up ? {} : { state: "offline" as const, error: n.error ?? "the head cannot reach it" }),
			};
			if (prev) list[list.indexOf(prev)] = next;
			else list.push(next);
		}
		set({ ...state, list, head: { ...h, name: head.name, state: "online", error: undefined } });
	} catch (e) {
		const err = e as Error & { code?: number };
		set({ ...state, head: { ...h, state: /token/i.test(err.message) ? "refused" : "offline", error: redactTokens(err.message) } });
	} finally {
		head?.close();
	}
}

let probing = false;
/** Everything again: the head's list, each machine's offer, then the apps of those that newly answer. */
export async function refresh(): Promise<void> {
	if (probing) return;
	probing = true;
	try {
		await headList();
		const results = await Promise.all(state.list.map(async (m) => [m.host, await probe(m)] as const));
		const fresh: Machine[] = [];
		const list = state.list.map((m) => {
			const r = results.find(([h]) => h === m.host)?.[1];
			if (!r) return m;
			const next = { ...m, ...r, id: m.source === "direct" ? (r.name ?? m.name) : m.id };
			if (next.state === "online" && m.state !== "online") fresh.push(next);
			return next;
		});
		set({ ...state, list });
		for (const m of fresh) void loadApps(m.id);
	} finally {
		probing = false;
	}
}

/** Reads machine `id`'s apps (a Mac's applications and simulators, a GPU machine's programs). */
export async function loadApps(id: string): Promise<void> {
	const m = machineById(id);
	if (!m?.offer || m.state !== "online") return;
	let n: KwNode | undefined;
	try {
		n = await KwNode.connect(m.url, { client: "unkernel page (apps)" });
		await n.lease({ cores: 0 });
		let apps: MachineApp[] = [], sims: DisplaySim[] | undefined;
		if (m.offer.display) {
			const l = await Promise.race([displayLists(n), new Promise<never>((_, no) => setTimeout(() => no(new Error("kwdisplay did not answer")), APPS_MS))]);
			apps = l.apps.map((a: DisplayApp) => ({ id: a.bundle || a.path, name: a.name, icon: a.icon ? `data:image/png;base64,${a.icon}` : "", bundle: a.bundle || a.path, running: a.running }));
			sims = l.sims;
		} else if (m.offer.execGpu) {
			const r = await execOutput(n, ["kwapp", "--list"], { env: { PATH: "/usr/local/bin:/usr/bin:/bin" } });
			const list = JSON.parse(r.stdout || "[]") as { id: string; name: string; exec: string[]; icon: string }[];
			apps = list.map((a) => ({ id: a.id, name: a.name, icon: a.icon, argv: a.exec }));
		}
		const cur = machineById(id);
		if (cur) set({ ...state, list: state.list.map((x) => (x.id === id ? { ...x, apps, ...(sims ? { sims } : {}) } : x)) });
	} catch {
		// No apps to list (a node without kwapp, kwdisplay down): an empty list, which the window says.
		if (machineById(id)) set({ ...state, list: state.list.map((x) => (x.id === id && !x.apps ? { ...x, apps: [] } : x)) });
	} finally {
		n?.close();
	}
}

/** Tailnet peers with a kwnode on 7443 (a hello without a token: "token" error), once per load each. */
const askedPeers = new Set<string>();
async function tailnetOffers(): Promise<void> {
	const devices = ui$().get().tailscale.devices ?? [];
	for (const d of devices) {
		if (!d.online || !d.address || askedPeers.has(d.address)) continue;
		askedPeers.add(d.address);
		const url = `ws://${d.address}:7443/`;
		if (nodeBlocker(url) || state.list.some((m) => nodeHost(m.url) === nodeHost(url))) continue;
		try {
			(await KwNode.connect(url, { client: "unkernel page (discovery)", token: "" })).close();
		} catch (e) {
			if ((e as { code?: number }).code !== TOKEN_ERROR) continue;
			set({ ...state, offers: [...state.offers.filter((o) => o.address !== d.address), { name: d.name, address: d.address, url }] });
		}
	}
}

/** Starts finding the machines (main.tsx, once the UI exists): now, then every PROBE_MS while the page is visible. */
export function startMachines(): void {
	rebuild();
	const tick = () => {
		if (document.visibilityState !== "visible") return;
		void refresh();
		void tailnetOffers();
	};
	tick();
	setInterval(tick, PROBE_MS);
	document.addEventListener("visibilitychange", tick);
}

// ---- the menus --------------------------------------------------------------------------

const ICON_PATH: Record<MachineKind, string> = {
	mac: '<path d="M5 5.5A1.5 1.5 0 0 1 6.5 4h11A1.5 1.5 0 0 1 19 5.5V14H5V5.5ZM7 6v6h10V6H7ZM2 15.5h20l-.6 1.6a2 2 0 0 1-1.9 1.4H4.5a2 2 0 0 1-1.9-1.4L2 15.5Z"/>',
	linux: '<path fill-rule="evenodd" d="M4 3.5h16a1 1 0 0 1 1 1V10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Zm2 2.6v2.3h2.3V6.1H6Zm-2 7h16a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5.5a1 1 0 0 1 1-1Zm2 2.6v2.3h2.3v-2.3H6Z"/>',
	gpu: '<path fill-rule="evenodd" d="M2 6.5h18A2 2 0 0 1 22 8.5v8a2 2 0 0 1-2 2H6.5V21h-2v-2.5H2v-12Zm6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm8 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/>',
	head: '<path d="M12 2.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm-7 12a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm14 0a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM11 8.5h2v3.3l4.6 2.7-1 1.7L12 13.5l-4.6 2.7-1-1.7L11 11.8V8.5Z"/>',
};
const DOT: Record<MachineState, string> = { online: "#22c55e", checking: "#a1a1aa", offline: "#71717a", refused: "#ef4444" };
const COLORS: Record<MachineKind, [string, string]> = { mac: ["#64748b", "#1e293b"], gpu: ["#16a34a", "#14532d"], linux: ["#ea580c", "#7c2d12"], head: ["#7c3aed", "#3b0764"] };
const GRAY: [string, string] = ["#52525b", "#27272a"];
const stateWord: Record<MachineState, string> = { online: "online", checking: "checking", offline: "offline", refused: "refused" };
const kindWord: Record<MachineKind, string> = { mac: "Mac", gpu: "GPU machine", linux: "Linux server", head: "Head" };

/** A machine's icon: its kind's pictogram and a status dot in the corner. */
export const machineIcon = (kind: MachineKind, st: MachineState): AppIcon => ({
	svg: `${ICON_PATH[kind]}<circle cx="20" cy="20" r="3.6" fill="${DOT[st]}" stroke="#0a0a0a" stroke-width="1.4"/>`,
});
export const machineColors = (kind: MachineKind, st: MachineState): [string, string] => (st === "online" ? COLORS[kind] : GRAY);
export const machineKindWord = (k: MachineKind): string => kindWord[k];

const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
export const machineWinId = (id: string): string => `machine-${safe(id)}`;
/** The registry ids of a machine's app and simulator (their menu entries, pins). */
export const machineAppKey = (m: Machine, a: MachineApp): string => `mapp-${safe(m.id)}-${safe(a.id)}`;
export const machineSimKey = (m: Machine, udid: string): string => `msim-${safe(m.id)}-${safe(udid)}`;

let unregister: (() => void) | undefined;
let lastMenu = "";
/** The Machines group and each machine's apps in the registry (redone when they change). */
function syncMenu(): void {
	const key = JSON.stringify([state.head?.state, state.head?.name, state.list.map((m) => [m.id, m.kind, m.state, m.apps?.length, m.sims?.length]), state.offers.length]);
	if (key === lastMenu) return;
	lastMenu = key;
	void import("./components/Machine.tsx").then(({ openMachine, openAddMachine }) => {
		const entries: PageApp[] = [];
		if (state.head) {
			const h = state.head;
			entries.push({
				kind: "page", id: "machine-head", title: h.name, desc: `Head · ${stateWord[h.state]}${h.error ? ` (${h.error})` : ""}`,
				icon: machineIcon("head", h.state), colors: machineColors("head", h.state), win: machineWinId("head"), open: () => openMachine("head"),
			});
		}
		for (const m of state.list) {
			entries.push({
				kind: "page", id: `machine-${safe(m.id)}`, title: m.name,
				desc: `${kindWord[m.kind]} · ${stateWord[m.state]}${m.error ? ` (${m.error})` : ""}`,
				icon: machineIcon(m.kind, m.state), colors: machineColors(m.kind, m.state), win: machineWinId(m.id), open: () => openMachine(m.id),
			});
		}
		entries.push({
			kind: "page", id: "machine-add", title: state.offers.length ? `Add a machine (${state.offers.length} found)` : "Add a machine", desc: "A head, or a kwnode by URL and token",
			icon: { svg: '<path d="M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7V4Z"/>' }, colors: GRAY, win: "machine-add", open: openAddMachine,
		});
		const groups = [defineGroup({ id: "machines", title: "Machines", desc: "Your machines: their apps, resources, storage and Docker", top: true, icon: { svg: ICON_PATH.linux } }, entries)];
		for (const m of state.list) {
			const apps: PageApp[] = [];
			for (const a of m.apps ?? []) {
				apps.push({
					kind: "page", id: machineAppKey(m, a), title: `${a.name} on ${m.name}`, desc: `Runs on ${m.name}`,
					icon: a.icon ? { src: a.icon } : machineIcon(m.kind, m.state), colors: GRAY,
					open: () => openMachineApp(m, a),
				});
			}
			for (const s of m.sims ?? []) {
				apps.push({
					kind: "page", id: machineSimKey(m, s.udid), title: `${s.name} (${s.runtime}) on ${m.name}`, desc: `The ${s.family} simulator, in Simulator on ${m.name}`,
					icon: { svg: '<path fill-rule="evenodd" d="M8 2h8a2.5 2.5 0 0 1 2.5 2.5v15A2.5 2.5 0 0 1 16 22H8a2.5 2.5 0 0 1-2.5-2.5v-15A2.5 2.5 0 0 1 8 2Zm0 2v16h8V4H8Zm2.5 13h3v1.5h-3V17Z"/>' }, colors: GRAY,
					open: () => macOpenSim(m.name, s.udid),
				});
			}
			if (apps.length) groups.push(defineGroup({ id: `machine-apps-${safe(m.id)}`, title: `On ${m.name}`, category: false }, apps));
		}
		unregister?.();
		unregister = desktop.apps.add(groups as never);
	});
}

/** Opens one of `m`'s apps: a Mac's in a window of this desktop (macapps.ts), a GPU machine's through kwapp (kwapps.ts). */
export async function openMachineApp(m: Machine, a: MachineApp): Promise<void> {
	if (a.bundle) {
		if (!isMacNode(m.name)) { KW.ui?.toast(`${m.name}: reboot to use its apps (it joins this page's machines at the next boot)`); return; }
		macOpen(m.name, a.bundle);
		return;
	}
	if (!a.argv) return;
	try {
		const n = await KwNode.connect(m.url, { client: "unkernel page (app)" });
		await n.lease({ cores: 0 });
		const s = await openApp(n, { argv: a.argv, env: {}, cwd: "/kw" });
		void s.exit.finally(() => n.close());
		openAppWindow(s, { argv: a.argv, node: m.name });
	} catch (e) {
		KW.ui?.toast(`${a.name} on ${m.name}: ${redactTokens((e as Error).message)}`);
	}
}
