// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A machine's window (machines.ts: the menus' Machines section opens one per
// machine, id machine-<id>), and Add a machine. A machine's window is a
// header (its kind's tile, its name, what it is, its state) over six tabs:
// - Overview: what the machine is and offers, in words, and why it is
//   refused or offline, with the fix.
// - Resources: its CPU and memory every 2 s while the tab shows (STATS'
//   `machine`: the CPUs' ticks, so the use between two samples), its
//   traffic, and its GPUs as the head measured them.
// - Apps: a Mac's applications and simulators (macapps.ts: its session
//   starts on the first one opened), a GPU machine's graphical programs
//   (kwapp --list); each one pinnable.
// - Storage: its volumes, each with whether the next boot mounts it.
// - Docker: its containers over the `docker` service (start, stop, remove,
//   logs, a shell in a terminal through kwrun).
// - Settings: what this tab uses of it (cores, GPU), its token, removing it.
// Each window holds one connection to its machine while it is open (closed
// with it). The head's window lists the head's machines and its settings.
// A change is saved at once; a banner offers the reboot that applies it.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { App, AppMeta } from "../apps/types.ts";
import { agoSince, fmtPct, fmtRate, fmtSize, plural } from "../format.ts";
import { KW } from "../kw.ts";
import { macNodes$, macOpenSim, macStop, isMacNode } from "../macapps.ts";
import {
	addMachine, loadApps, machineAppKey, machineById, machineColors, machineIcon, machineKindWord, machineSimKey, machineWinId, machines$,
	openMachineApp, rebootPending, refresh, removeMachine, setHead, setToken, setUse, setVolume, useMachines, volumeOn,
	type Machine, type MachineApp, type MachineState,
} from "../machines.ts";
import { joinNodeUrl, nodeBlocker, nodeHost, redactTokens } from "../nodes.ts";
import { isPinned, pin, unpin } from "../pins.ts";
import {
	dockerContainers, dockerLogs, dockerRemove, dockerStart, dockerStop, KwNode,
	type DockerContainer, type KwNodeStats, type KwNodeVolume,
} from "../sdk.ts";
import { useStore } from "../store.ts";
import { desktop, wm, wm$ } from "../wm.ts";
import { fullness, Meter, Spark, TONE, type Series } from "./Charts.tsx";
import { AppGlyph } from "./icons.tsx";
import type { Point } from "../stats.ts";

type TabId = "overview" | "resources" | "apps" | "storage" | "docker" | "settings";
const TABS: { id: TabId; name: string }[] = [
	{ id: "overview", name: "Overview" }, { id: "resources", name: "Resources" }, { id: "apps", name: "Apps" },
	{ id: "storage", name: "Storage" }, { id: "docker", name: "Docker" }, { id: "settings", name: "Settings" },
];
const SAMPLE_MS = 2000, SAMPLES = 90, DOCKER_MS = 5000;

// ---- windows ------------------------------------------------------------------------

const roots = new Map<string, { el: HTMLElement; root: Root }>();

function openWindow(winId: string, title: string, glyph: AppMeta["glyph"], colors: [string, string] | undefined, body: ReactNode, size: { w: number; h: number }): void {
	let r = roots.get(winId);
	if (!r) {
		const el = document.createElement("div");
		el.className = "machine-win kw-app h-full outline-none";
		el.tabIndex = -1;
		r = { el, root: createRoot(el) };
		roots.set(winId, r);
	}
	r.root.render(body);
	if (wm.get(winId)) {
		wm.update(winId, { title });
		wm.focus(winId);
		return;
	}
	const a = wm$.get().area;
	const meta: AppMeta = { id: "machine", title: "Machine", glyph, ...(colors ? { colors } : {}) };
	wm.open({
		id: winId, meta, title, content: r.el, dockId: `dock-${winId}`,
		onFocus: () => { const el = roots.get(winId)?.el; if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true }); },
		w: Math.min(size.w, Math.max(360, (a.w || innerWidth) - 40)), h: Math.min(size.h, Math.max(320, (a.h || innerHeight) - 40)), minW: 360, minH: 320,
		onRelease: () => {
			const x = roots.get(winId);
			roots.delete(winId);
			// After React's commit that let go of the element.
			queueMicrotask(() => x?.root.unmount());
		},
	});
}

/** Opens machine `id`'s window ("head": the head's), on `tab` if given. */
export function openMachine(id: string, tab?: TabId): void {
	if (id === "head") {
		const h = machines$.get().head;
		if (!h) return;
		openWindow(machineWinId("head"), h.name, machineIcon("head", h.state), machineColors("head", h.state), <HeadWindow />, { w: 680, h: 520 });
		return;
	}
	const m = machineById(id);
	if (!m) return;
	openWindow(machineWinId(id), m.name, machineIcon(m.kind, m.state), machineColors(m.kind, m.state),
		<MachineWindow key={tab ? `${tab}-${Date.now()}` : "w"} id={m.id} host={m.host} tab={tab} />, { w: 780, h: 580 });
}

/** Opens Add a machine (`url`: a found machine's, filled in). */
export function openAddMachine(url?: string): void {
	openWindow("machine-add", "Add a machine", { svg: '<path d="M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7V4Z"/>' }, undefined, <AddMachine key={url ?? ""} url={url} />, { w: 560, h: 520 });
}

// ---- small parts ----------------------------------------------------------------------

const STATE_WORD: Record<MachineState, string> = { online: "Online", checking: "Checking…", offline: "Offline", refused: "Refused" };
const STATE_TONE: Record<MachineState, string> = { online: "bg-ok", checking: "bg-off animate-pulse", offline: "bg-off", refused: "bg-err" };

function StatePill({ state }: { state: MachineState }) {
	return (
		<span className="inline-flex h-6 flex-none items-center gap-1.5 rounded-full border border-line px-2.5 text-[12px] text-muted">
			<span aria-hidden="true" className={`size-2 rounded-full ${STATE_TONE[state]}`} />{STATE_WORD[state]}
		</span>
	);
}

function Tile({ icon, colors, size = 44 }: { icon: Parameters<typeof AppGlyph>[0]["icon"]; colors: [string, string]; size?: number }) {
	return (
		<span aria-hidden="true" className="flex flex-none items-center justify-center rounded-xl text-white shadow-sm"
			style={{ width: size, height: size, background: `linear-gradient(160deg, ${colors[0]}, ${colors[1]})` }}>
			<AppGlyph icon={icon} size={Math.round(size * 0.58)} />
		</span>
	);
}

function Banner({ tone, title, children, action }: { tone: "warn" | "err" | "info"; title: string; children?: ReactNode; action?: ReactNode }) {
	const ring = tone === "err" ? "border-err/40 bg-err/8" : tone === "warn" ? "border-warn/40 bg-warn/8" : "border-line bg-ink/4";
	return (
		<div role={tone === "info" ? "status" : "alert"} className={`flex items-start gap-3 rounded-lg border px-3.5 py-2.5 ${ring}`}>
			<div className="min-w-0 flex-1">
				<p className="text-[13px] font-medium text-fg">{title}</p>
				{children && <div className="mt-0.5 text-[12.5px] text-muted">{children}</div>}
			</div>
			{action && <div className="flex flex-none items-center gap-2">{action}</div>}
		</div>
	);
}

/** A labelled list of facts, two columns where wide. */
function Facts({ rows }: { rows: [string, ReactNode][] }) {
	return (
		<dl className="grid grid-cols-[10rem_1fr] gap-x-6 gap-y-2.5 text-[13px]">
			{rows.map(([k, v]) => (
				<div key={k} className="contents">
					<dt className="text-faint">{k}</dt>
					<dd className="min-w-0 text-fg">{v}</dd>
				</div>
			))}
		</dl>
	);
}

function Card({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
	return (
		<section className="rounded-xl border border-line bg-surface p-4">
			<header className="mb-3 flex items-baseline justify-between gap-3">
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				{aside && <span className="text-[12px] text-faint tabular-nums">{aside}</span>}
			</header>
			{children}
		</section>
	);
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<div className="flex flex-col items-center gap-1.5 rounded-xl border border-dashed border-line px-6 py-10 text-center">
			<p className="text-[13.5px] font-medium text-fg">{title}</p>
			{children && <div className="max-w-sm text-[12.5px] text-muted">{children}</div>}
		</div>
	);
}

/** "Reboot to apply" while what is saved differs from this boot. */
function RebootBanner() {
	useStore((s) => s.options);
	if (!rebootPending()) return null;
	return (
		<Banner tone="info" title="Saved. Reboot to apply" action={<button type="button" className="btn btn-sm btn-primary" onClick={() => KW.ui?.reboot()}>Reboot</button>}>
			Machine changes take effect when the system starts again.
		</Banner>
	);
}

const toastErr = (what: string) => (e: unknown) => KW.ui?.toast(`${what}: ${redactTokens((e as Error).message)}`);

// ---- the connection a window holds -------------------------------------------------------

interface Conn { node: KwNode | null; error: string; leased: () => Promise<KwNode>; lost: () => void }

/** One connection to `m` while its window is open and it is online (a lease of no cores, for Docker). */
function useConn(m: Machine | undefined): Conn {
	const [node, setNode] = useState<KwNode | null>(null);
	const [error, setError] = useState("");
	const lease = useRef<Promise<unknown> | null>(null);
	const [gen, setGen] = useState(0);
	const url = m?.state === "online" ? m.url : "";
	useEffect(() => {
		if (!url) return;
		let gone = false, n: KwNode | null = null;
		setError("");
		KwNode.connect(url, { client: "unkernel page (machine window)" }).then((x) => {
			if (gone) return x.close();
			n = x;
			lease.current = null;
			setNode(x);
		}, (e: Error) => gone || setError(redactTokens(e.message)));
		return () => { gone = true; n?.close(); setNode(null); };
	}, [url, gen]);
	return {
		node, error,
		/** A call failed: a connection that went (the node restarted) is made again, after a breath. */
		lost: () => { if (node?.closed) setTimeout(() => setGen((g) => g + 1), 1000); },
		leased: async () => {
			if (!node) throw new Error(error || "not connected");
			lease.current ??= node.lease({ cores: 0 });
			await lease.current;
			return node;
		},
	};
}

// ---- a machine's window -------------------------------------------------------------------

function MachineWindow({ id, host, tab }: { id: string; host: string; tab?: TabId }) {
	const st = useMachines();
	const m = st.list.find((x) => x.id === id) ?? st.list.find((x) => x.host === host);
	const [cur, setCur] = useState<TabId>(tab ?? (m?.state === "refused" ? "settings" : "overview"));
	const conn = useConn(m);
	if (!m) return <div className="p-6"><Empty title="This machine is gone">It was removed, or its head no longer lists it.</Empty></div>;
	const onKey = (e: React.KeyboardEvent) => {
		const i = TABS.findIndex((t) => t.id === cur);
		const next = e.key === "ArrowRight" ? TABS[(i + 1) % TABS.length] : e.key === "ArrowLeft" ? TABS[(i + TABS.length - 1) % TABS.length] : null;
		if (!next) return;
		e.preventDefault();
		setCur(next.id);
		(e.currentTarget.querySelector(`[data-tab="${next.id}"]`) as HTMLElement | null)?.focus();
	};
	return (
		<div className="flex h-full min-h-0 flex-col bg-bg font-sans text-fg">
			<header className="flex flex-none items-center gap-3.5 px-5 pt-4 pb-3">
				<Tile icon={machineIcon(m.kind, m.state)} colors={machineColors(m.kind, m.state)} />
				<div className="min-w-0 flex-1">
					<h2 className="truncate text-[17px] font-semibold tracking-tight">{m.name}</h2>
					<p className="truncate text-[12.5px] text-muted">{describe(m)}</p>
				</div>
				<StatePill state={m.state} />
			</header>
			<div role="tablist" aria-label={`${m.name} sections`} onKeyDown={onKey} className="flex flex-none gap-1 overflow-x-auto border-b border-line px-4">
				{TABS.map((t) => (
					<button key={t.id} type="button" role="tab" data-tab={t.id} aria-label={t.id === "apps" && m.apps?.length ? `Apps, ${m.apps.length + (m.sims?.length ?? 0)}` : undefined} aria-selected={t.id === cur} tabIndex={t.id === cur ? 0 : -1} onClick={() => setCur(t.id)}
						className="relative h-9 flex-none px-2.5 text-[13px] text-muted transition-colors hover:text-fg aria-selected:text-fg aria-selected:after:absolute aria-selected:after:inset-x-2 aria-selected:after:bottom-[-1px] aria-selected:after:h-[2px] aria-selected:after:rounded-full aria-selected:after:bg-accent">
						{t.name}{t.id === "apps" && m.apps?.length ? <span className="ml-1.5 text-[11.5px] text-faint tabular-nums">{m.apps.length + (m.sims?.length ?? 0)}</span> : null}
					</button>
				))}
			</div>
			<div role="tabpanel" className="min-h-0 flex-1 overflow-auto overscroll-contain px-5 pt-4 pb-6">
				<div className="flex flex-col gap-4">
					<RebootBanner />
					<Problem m={m} onFix={() => { setCur("settings"); requestAnimationFrame(() => document.getElementById(`tok-${m.id}`)?.focus()); }} />
					{cur === "overview" && <Overview m={m} />}
					{cur === "resources" && <Resources m={m} conn={conn} />}
					{cur === "apps" && <Apps m={m} />}
					{cur === "storage" && <Storage m={m} conn={conn} />}
					{cur === "docker" && <Docker m={m} conn={conn} />}
					{cur === "settings" && <Settings m={m} />}
				</div>
			</div>
		</div>
	);
}

const transportWord = (t: string) => (t === "webtransport" ? "WebTransport" : "WebSocket");
const OS_WORD = (m: Machine) => (m.kind === "mac" ? "macOS" : "Linux");
function describe(m: Machine): string {
	const o = m.offer;
	const parts = [machineKindWord(m.kind)];
	if (o) parts.push(m.kind === "mac" ? (o.arch === "aarch64" ? "Apple silicon" : o.arch) : `Linux ${o.arch}`);
	if (m.name !== m.host) parts.push(m.host);
	return parts.join(" · ");
}

/** Why it is not online, in words, with its fix. */
function Problem({ m, onFix }: { m: Machine; onFix: () => void }) {
	if (m.state === "refused") {
		return (
			<Banner tone="err" title="It refused this tab" action={<button type="button" className="btn btn-sm" onClick={onFix}>Enter its token</button>}>
				{/origin/i.test(m.error ?? "") ? "Its allow_origins does not list this page: add the page's origin to its kwnode.toml." : "The token is wrong or missing."}
				{m.error && <span className="mt-1 block font-mono text-[11.5px] text-faint">{m.error}</span>}
			</Banner>
		);
	}
	if (m.state === "offline") {
		return (
			<Banner tone="warn" title={m.seen ? `Offline, last seen ${agoSince(m.seen)}` : "Not reachable"}
				action={<button type="button" className="btn btn-sm" onClick={() => void refresh()}>Try again</button>}>
				Check that the machine is on and its kwnode runs, and that this browser can reach {m.host}.
				{m.error && <span className="mt-1 block font-mono text-[11.5px] text-faint">{m.error}</span>}
			</Banner>
		);
	}
	return null;
}

function Overview({ m }: { m: Machine }) {
	const o = m.offer, h = m.head;
	const runs = !o ? "—" : o.executor === "hvf" ? "On its CPU, through Hypervisor.framework" : o.executor === "wasmtime" ? "In wasmtime" : "Natively";
	const programs = !o ? "—" : o.exec ? (o.execGpu ? "Yes, with its GPU (kwrun)" : "Yes (kwrun)") : "No";
	const gpu = !o ? "—" : [o.gpuVk && "Vulkan", o.gpuGl && "OpenGL", o.execGpu && "native apps", o.gpuSmi && "nvidia-smi"].filter(Boolean).join(", ") || "None";
	const shows = !o ? "—" : o.display ? "macOS apps and simulators, as windows here" : o.execGpu ? "Linux graphical apps, as windows here" : "None";
	const uses = m.use.cores === "0" && !m.use.gpu ? "Nothing yet (Settings)" : [m.use.cores === "0" ? "" : m.use.cores === "" ? "all its free cores" : plural(Number(m.use.cores), "core"), m.use.gpu ? "its GPU" : ""].filter(Boolean).join(" and ");
	const mac = useSyncExternalStore(macNodes$.subscribe, macNodes$.get).find((x) => x.node === m.name);
	return (
		<>
			<Card title="About">
				<Facts rows={[
					["System", o ? `${OS_WORD(m)}, ${o.arch}` : "—"],
					["Lends", o ? `${plural(o.cores, "core")} and ${fmtSize(o.ramBytes)} of memory` : h ? `${plural(h.cores, "core")} and ${fmtSize(h.ramBytes)} of memory` : "—"],
					["GPU", gpu],
					["Guest code on its cores", runs],
					["Its own programs", programs],
					["Shows apps", shows],
					["Volumes", !o ? "—" : o.volumes ? "Yes (Storage)" : "None"],
					["Services", !o ? "—" : o.services ? "Yes (Docker, others)" : "None"],
				]} />
			</Card>
			<Card title="Connection">
				<Facts rows={[
					["Address", <span className="font-mono text-[12.5px]">{m.host}</span>],
					["Found through", m.source === "head" ? `The head (${machines$.get().head?.name ?? "head"})` : "Added by its address"],
					["Last answered", m.seen ? agoSince(m.seen) : "—"],
					...(h?.rttMs !== undefined ? [["Round trip from the head", `${h.rttMs.toFixed(1)} ms`] as [string, ReactNode]] : []),
					["This system uses", uses],
					...(mac ? [["Apps session", mac.state === "on" ? `Running, over ${transportWord(mac.transport)}` : mac.state === "connecting" ? "Starting…" : mac.state === "error" ? `Stopped: ${mac.error}` : "Starts when you open one of its apps"] as [string, ReactNode]] : []),
				]} />
			</Card>
		</>
	);
}

// ---- Resources -------------------------------------------------------------------------

interface Sample { t: number; cpu: number | null; mem: number | null; inRate: number; outRate: number }

function Resources({ m, conn }: { m: Machine; conn: Conn }) {
	const [samples, setSamples] = useState<Sample[]>([]);
	const [last, setLast] = useState<KwNodeStats | null>(null);
	const [error, setError] = useState("");
	// A kwnode older than STATS' `machine`: the head's measurement of it (every few seconds), if it has one.
	const load = useRef(m.head?.load);
	load.current = m.head?.load;
	useEffect(() => {
		const node = conn.node;
		if (!node) return;
		let prev: { t: number; s: KwNodeStats } | null = null, gone = false;
		const take = async () => {
			try {
				const s = await node.stats(), t = Date.now();
				if (gone) return;
				const hl = load.current;
				if (!s.machine && hl) s.machine = { cpus: hl.cpus, mem_total: hl.memTotal, mem_available: hl.memAvailable };
				const mm = s.machine;
				const bytes = (x: KwNodeStats) => Object.values(x.total).reduce((a, c) => [a[0]! + c.in_bytes, a[1]! + c.out_bytes], [0, 0]);
				let cpu: number | null = mm?.cpu_total === undefined && hl ? hl.busy / Math.max(1, hl.cpus) : null, inRate = 0, outRate = 0;
				if (prev) {
					const pm = prev.s.machine;
					if (mm?.cpu_total !== undefined && pm?.cpu_total !== undefined && mm.cpu_total > pm.cpu_total) cpu = (mm.cpu_busy! - pm.cpu_busy!) / (mm.cpu_total - pm.cpu_total);
					const dt = (t - prev.t) / 1000, [i0, o0] = bytes(prev.s), [i1, o1] = bytes(s);
					inRate = Math.max(0, (i1! - i0!) / dt);
					outRate = Math.max(0, (o1! - o0!) / dt);
				}
				prev = { t, s };
				setLast(s);
				setError("");
				setSamples((x) => [...x.slice(-(SAMPLES - 1)), { t, cpu, mem: mm ? (mm.mem_total - mm.mem_available) / mm.mem_total : null, inRate, outRate }]);
			} catch (e) {
				if (gone) return;
				if (node.closed) { gone = true; conn.lost(); return; }
				setError(redactTokens((e as Error).message));
			}
		};
		void take();
		const timer = setInterval(() => document.visibilityState === "visible" && void take(), SAMPLE_MS);
		return () => { gone = true; clearInterval(timer); };
	}, [conn.node]);

	if (m.state !== "online") return <Empty title="No live figures">They show while the machine is online.</Empty>;
	if (conn.error || error) return <Empty title="Cannot read its figures">{conn.error || error}</Empty>;
	const mm = last?.machine, now = samples[samples.length - 1];
	if (last && !mm) return <Empty title="It does not report its CPU and memory">Its kwnode predates these figures: update it, or add it through a head, which measures them.</Empty>;
	const points = samples as unknown as Point[];
	const series = (get: (s: Sample) => number | null, label: string, color: string, area = true): Series => ({ get: (p) => get(p as unknown as Sample), label, color, area });
	const gpus = m.head?.load?.gpus ?? [];
	const holding = (last?.leases ?? []).filter((l) => l.cores || l.ram);
	return (
		<>
			<div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
				<Card title="CPU" aside={mm ? plural(mm.cpus, "core") : undefined}>
					<p className="mb-2 text-[24px] font-semibold tabular-nums tracking-tight">{now?.cpu != null ? fmtPct(now.cpu) : "…"}<span className="ml-1.5 text-[12px] font-normal text-faint">busy</span></p>
					<Spark points={points} series={[series((s) => s.cpu, "CPU", TONE.cpu)]} max={1} fmt={fmtPct} label="CPU use" />
				</Card>
				<Card title="Memory" aside={mm ? `${fmtSize(mm.mem_total)} in all` : undefined}>
					<p className="mb-2 text-[24px] font-semibold tabular-nums tracking-tight">{mm ? fmtSize(mm.mem_total - mm.mem_available) : "…"}<span className="ml-1.5 text-[12px] font-normal text-faint">in use</span></p>
					{mm && <div className="mb-2"><Meter total={mm.mem_total} label="Memory" parts={[{ value: mm.mem_total - mm.mem_available, color: fullness(1 - mm.mem_available / mm.mem_total, TONE.mem), label: "in use", text: fmtSize(mm.mem_total - mm.mem_available) }]} /></div>}
					<Spark points={points} series={[series((s) => s.mem, "Memory", TONE.mem)]} max={1} fmt={fmtPct} label="Memory use" height={36} />
				</Card>
			</div>
			<Card title="Traffic with its clients" aside={now ? `↓ ${fmtRate(now.inRate)}  ↑ ${fmtRate(now.outRate)}` : undefined}>
				<Spark points={points} series={[series((s) => s.inRate, "In", TONE.net), series((s) => s.outRate, "Out", "var(--color-muted)", false)]} fmt={fmtRate} label="Traffic" height={44} />
				<p className="mt-2 text-[12px] text-faint">{holding.length ? `${holding.length === 1 ? "One guest holds" : `${holding.length} guests hold`} ${plural(holding.reduce((a, l) => a + l.cores, 0), "core")} and ${fmtSize(holding.reduce((a, l) => a + l.ram, 0))} there now.` : "No guest holds cores or memory there now."}</p>
			</Card>
			{gpus.length > 0 && (
				<Card title={gpus.length > 1 ? "GPUs" : "GPU"} aside="from the head, every few seconds">
					<div className="flex flex-col gap-3">
						{gpus.map((g, i) => (
							<div key={i} className="grid grid-cols-[4rem_1fr_auto] items-center gap-3 text-[12.5px]">
								<span className="text-muted">GPU {i}</span>
								<Meter total={100} label={`GPU ${i} use`} parts={[{ value: g.util, color: TONE.gpu, label: "busy", text: `${g.util}%` }]} />
								<span className="tabular-nums text-muted">{g.util}% · {fmtSize(g.memUsed * 1048576)} of {fmtSize(g.memTotal * 1048576)}</span>
							</div>
						))}
					</div>
				</Card>
			)}
		</>
	);
}

// ---- Apps ------------------------------------------------------------------------------

function PinButton({ id, name }: { id: string; name: string }) {
	const app = desktop.apps.get(id) as App | undefined;
	const [, force] = useState(0);
	if (!app) return null;
	const on = isPinned({ app });
	return (
		<button type="button" aria-pressed={on} aria-label={on ? `Unpin ${name}` : `Pin ${name}`} title={on ? "Unpin from Favorites" : "Pin to Favorites"}
			onClick={(e) => { e.stopPropagation(); if (on) unpin({ app }); else pin({ app }); force((x) => x + 1); }}
			className={`absolute top-1 right-1 flex size-6 items-center justify-center rounded-md text-[13px] transition-opacity hover:bg-ink/10 ${on ? "text-accent opacity-100" : "text-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}>
			{on ? "★" : "☆"}
		</button>
	);
}

function Apps({ m }: { m: Machine }) {
	const [q, setQ] = useState("");
	const [loading, setLoading] = useState(false);
	useEffect(() => {
		if (m.state === "online" && !m.apps) { setLoading(true); void loadApps(m.id).finally(() => setLoading(false)); }
	}, [m.id, m.state]);
	const o = m.offer;
	const shows = !!o && (o.display || o.execGpu);
	const apps = useMemo(() => (m.apps ?? []).filter((a) => a.name.toLowerCase().includes(q.trim().toLowerCase())).sort((a, b) => a.name.localeCompare(b.name)), [m.apps, q]);
	const sims = (m.sims ?? []).filter((s) => `${s.name} ${s.runtime}`.toLowerCase().includes(q.trim().toLowerCase()));
	if (m.state !== "online" && !m.apps) return <Empty title="No apps to show">Its apps show while the machine is online.</Empty>;
	if (o && !shows) return <Empty title="This machine shows no apps">It runs programs (kwrun, Docker) but offers no macOS display and no GPU programs.</Empty>;
	const needsBoot = m.kind === "mac" && !isMacNode(m.name);
	const pending = useStore((s) => s.options) && rebootPending();
	const open = (a: MachineApp) => void openMachineApp(m, a);
	return (
		<>
			{needsBoot && !pending && <Banner tone="info" title="Reboot to open its apps here" action={<button type="button" className="btn btn-sm btn-primary" onClick={() => KW.ui?.reboot()}>Reboot</button>}>This Mac joined after the system started.</Banner>}
			<div className="flex items-center gap-2">
				<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${m.name}'s apps`} aria-label={`Search ${m.name}'s apps`}
					className="field h-8 min-w-0 flex-1 px-2.5 text-[13px]" />
				<button type="button" className="btn btn-sm" disabled={loading || m.state !== "online"} onClick={() => { setLoading(true); void loadApps(m.id).finally(() => setLoading(false)); }}>{loading ? "Reading…" : "Refresh"}</button>
			</div>
			{loading && !m.apps ? <Empty title="Reading its apps…" /> : (
				<>
					<section>
						<h3 className="mb-2 text-[12px] font-medium text-faint">Applications <span className="tabular-nums">{apps.length}</span></h3>
						{apps.length ? (
							<div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-1.5">
								{apps.map((a) => (
									<div key={a.id} className="group relative">
										<button type="button" onClick={() => open(a)} title={a.bundle ?? a.argv?.join(" ")}
											className="flex w-full flex-col items-center gap-1.5 rounded-lg px-1.5 pt-3 pb-2 text-[12px] transition-colors hover:bg-ink/6 focus-visible:bg-ink/6">
											{a.icon ? <img src={a.icon} alt="" width={48} height={48} draggable={false} className="size-12 object-contain" />
												: <Tile icon={{ svg: '<path d="M4 5h16v14H4V5Zm2 4v8h12V9H6Z"/>' }} colors={machineColors(m.kind, "online")} size={44} />}
											<span className="line-clamp-2 w-full text-center leading-tight">{a.name}</span>
											{a.running && <span aria-label="running" className="absolute bottom-1 size-1 rounded-full bg-fg" />}
										</button>
										<PinButton id={machineAppKey(m, a)} name={a.name} />
									</div>
								))}
							</div>
						) : <p className="text-[12.5px] text-faint">{q ? "None matches." : "None found."}</p>}
					</section>
					{m.sims !== undefined && (
						<section>
							<h3 className="mb-2 text-[12px] font-medium text-faint">Simulators <span className="tabular-nums">{sims.length}</span></h3>
							<ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
								{sims.map((s) => (
									<li key={s.udid} className="group relative flex items-center gap-3 px-3.5 py-2.5">
										<span aria-hidden="true" className="text-muted"><AppGlyph icon={{ svg: '<path fill-rule="evenodd" d="M8 2h8a2.5 2.5 0 0 1 2.5 2.5v15A2.5 2.5 0 0 1 16 22H8a2.5 2.5 0 0 1-2.5-2.5v-15A2.5 2.5 0 0 1 8 2Zm0 2v16h8V4H8Zm2.5 13h3v1.5h-3V17Z"/>' }} size={20} /></span>
										<div className="min-w-0 flex-1">
											<p className="truncate text-[13px]">{s.name}</p>
											<p className="truncate text-[12px] text-faint">{s.runtime}{s.state === "Booted" ? " · running" : ""}</p>
										</div>
										<span className="relative flex size-6 items-center"><PinButton id={machineSimKey(m, s.udid)} name={s.name} /></span>
										<button type="button" className="btn btn-sm" onClick={() => needsBoot ? KW.ui?.toast("Reboot first: this Mac joined after the system started") : macOpenSim(m.name, s.udid)}>Open</button>
									</li>
								))}
								{!sims.length && <li className="px-3.5 py-3 text-[12.5px] text-faint">{q ? "None matches." : "No simulators: install a runtime in Xcode."}</li>}
							</ul>
						</section>
					)}
					{m.kind === "mac" && <MacSession m={m} />}
				</>
			)}
		</>
	);
}

function MacSession({ m }: { m: Machine }) {
	const s = useSyncExternalStore(macNodes$.subscribe, macNodes$.get).find((x) => x.node === m.name);
	if (!s || s.state === "off") return null;
	return (
		<p className="flex items-center gap-2 text-[12px] text-faint">
			<span>{s.state === "on" ? `Apps session running, over ${transportWord(s.transport)}.` : s.state === "connecting" ? "Apps session starting…" : `Apps session stopped: ${s.error}`}</span>
			{s.state === "on" && <button type="button" className="btn btn-sm" onClick={() => macStop(m.name)}>End session</button>}
		</p>
	);
}

// ---- Storage ---------------------------------------------------------------------------

function Storage({ m, conn }: { m: Machine; conn: Conn }) {
	const [vols, setVols] = useState<KwNodeVolume[] | null>(null);
	const [error, setError] = useState("");
	const dataNode = useStore((s) => s.options.datanode);
	useStore((s) => s.options.voloff);
	useEffect(() => {
		if (!conn.node || !m.offer?.volumes) return;
		let gone = false;
		conn.node.volumes().then((v) => gone || setVols(v), (e: Error) => gone || setError(redactTokens(e.message)));
		return () => { gone = true; };
	}, [conn.node, m.offer?.volumes]);
	if (m.state !== "online") return <Empty title="No volumes to show">They show while the machine is online.</Empty>;
	if (m.offer && !m.offer.volumes) return <Empty title="This machine shares no volumes">Add [[volume]] entries to its kwnode.toml to share folders or disks with your guests.</Empty>;
	if (conn.error || error) return <Empty title="Cannot read its volumes">{conn.error || error}</Empty>;
	if (!vols) return <Empty title="Reading its volumes…" />;
	if (!vols.length) return <Empty title="No volumes">Its kwnode.toml lists none.</Empty>;
	return (
		<>
			<ul className="flex flex-col gap-3">
				{vols.map((v) => {
					const id = `${m.name}:${v.name}`, data = dataNode === id, on = data || volumeOn(id);
					const where = data ? "/data (your data disk)" : v.path || `/mnt/${m.name}/${v.name}`;
					return (
						<li key={v.name} className="rounded-xl border border-line bg-surface p-4">
							<div className="flex items-start gap-3">
								<div className="min-w-0 flex-1">
									<p className="flex items-center gap-2 text-[13.5px] font-medium">
										{v.name}
										<span className="rounded-full border border-line px-2 py-px text-[11px] font-normal text-muted">{v.mode === "shared" ? "Shared folder" : "Disk"}</span>
									</p>
									<p className="mt-0.5 text-[12.5px] text-muted">At <span className="font-mono text-[12px]">{where}</span>{v.holder && !data ? ` · in use by ${v.holder}` : ""}</p>
								</div>
								<label className="flex flex-none items-center gap-2 text-[12.5px] text-muted">
									<input type="checkbox" checked={on} disabled={data} onChange={(e) => setVolume(id, e.target.checked)} />
									Mount at boot
								</label>
							</div>
							{v.size > 0 && (
								<div className="mt-3 flex items-center gap-3 text-[12px] text-faint">
									<div className="flex-1"><Meter total={v.size} label={`${v.name} use`} parts={[{ value: v.used, color: fullness(v.used / v.size, TONE.disk), label: "used", text: fmtSize(v.used) }]} /></div>
									<span className="tabular-nums">{fmtSize(v.used)} of {fmtSize(v.size)}</span>
								</div>
							)}
						</li>
					);
				})}
			</ul>
			<p className="text-[12px] text-faint">A shared folder shows the same files to every guest of this machine, changes at once. A disk belongs to one guest at a time; its reads and writes are kept in this browser across boots. Settings, Storage chooses a disk as your data disk.</p>
		</>
	);
}

// ---- Docker ----------------------------------------------------------------------------

function Docker({ m, conn }: { m: Machine; conn: Conn }) {
	const [list, setList] = useState<DockerContainer[] | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [logs, setLogs] = useState<{ id: string; text: string } | null>(null);
	const [all, setAll] = useState(true);
	const load = async () => {
		try {
			const n = await conn.leased();
			setList(await dockerContainers(n));
			setError("");
		} catch (e) {
			if (conn.node?.closed) return conn.lost();
			setError(redactTokens((e as Error).message));
		}
	};
	useEffect(() => {
		if (!conn.node || !m.offer?.services) return;
		void load();
		const t = setInterval(() => document.visibilityState === "visible" && void load(), DOCKER_MS);
		return () => clearInterval(t);
	}, [conn.node, m.offer?.services]);
	if (m.state !== "online") return <Empty title="No containers to show">They show while the machine is online.</Empty>;
	if (m.offer && !m.offer.services) return <Empty title="No Docker here">This machine offers no services, so its Docker is not reachable.</Empty>;
	if (conn.error) return <Empty title="Cannot reach the machine">{conn.error}</Empty>;
	if (error && !list) return <Empty title="Docker does not answer">{/no such service|unknown service|service/i.test(error) ? "Its kwnode.toml has no docker service (services: docker = \"unix:/var/run/docker.sock\")." : error}</Empty>;
	if (!list) return <Empty title="Reading its containers…" />;
	const act = async (c: DockerContainer, what: string, f: (n: KwNode) => Promise<void>) => {
		setBusy(c.Id);
		try { await f(await conn.leased()); await load(); } catch (e) { toastErr(`${what} ${nameOf(c)}`)(e); } finally { setBusy(null); }
	};
	const shown = list.filter((c) => all || c.State === "running").sort((a, b) => Number(b.State === "running") - Number(a.State === "running") || nameOf(a).localeCompare(nameOf(b)));
	const running = list.filter((c) => c.State === "running").length;
	return (
		<>
			<div className="flex items-center gap-3">
				<p className="flex-1 text-[12.5px] text-muted">{plural(list.length, "container")}, {running} running</p>
				<label className="flex items-center gap-2 text-[12.5px] text-muted"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Show stopped</label>
				<button type="button" className="btn btn-sm" onClick={() => void load()}>Refresh</button>
			</div>
			{error && <Banner tone="warn" title="The last refresh failed">{error}</Banner>}
			{shown.length ? (
				<ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
					{shown.map((c) => {
						const up = c.State === "running", b = busy === c.Id;
						const ports = c.Ports.filter((p) => p.PublicPort).map((p) => `${p.PublicPort}→${p.PrivatePort}`);
						return (
							<li key={c.Id} className="flex flex-col gap-2 px-3.5 py-3">
								<div className="flex items-center gap-3">
									<span aria-hidden="true" className={`size-2 flex-none rounded-full ${up ? "bg-ok" : "bg-off"}`} />
									<div className="min-w-0 flex-1">
										<p className="truncate text-[13px] font-medium">{nameOf(c)}</p>
										<p className="truncate text-[12px] text-faint"><span className="font-mono">{c.Image}</span> · {c.Status}{ports.length ? ` · ports ${[...new Set(ports)].join(", ")}` : ""}</p>
									</div>
									<div className="flex flex-none items-center gap-1.5">
										{up ? <button type="button" className="btn btn-sm" disabled={b} onClick={() => void act(c, "Stop", (n) => dockerStop(n, c.Id))}>Stop</button>
											: <button type="button" className="btn btn-sm" disabled={b} onClick={() => void act(c, "Start", (n) => dockerStart(n, c.Id))}>Start</button>}
										<button type="button" className="btn btn-sm" aria-expanded={logs?.id === c.Id} onClick={() => {
											if (logs?.id === c.Id) return setLogs(null);
											void conn.leased().then((n) => dockerLogs(n, c.Id)).then((text) => setLogs({ id: c.Id, text }), toastErr(`Logs of ${nameOf(c)}`));
										}}>Logs</button>
										{m.offer?.exec && <button type="button" className="btn btn-sm" disabled={!up} title={up ? "A shell in the container, in a terminal" : "Start it first"} onClick={() => void shellInto(m, c)}>Terminal</button>}
										<button type="button" className="btn btn-sm text-err" disabled={b} onClick={() => void (async () => {
											if (!await KW.ui?.ask({ title: `remove ${nameOf(c)}`, msg: `The container ${nameOf(c)} is stopped and deleted from ${m.name}, with what it wrote outside its volumes.`, ok: "Remove", danger: true })) return;
											await act(c, "Remove", (n) => dockerRemove(n, c.Id));
										})()}>Remove</button>
									</div>
								</div>
								{logs?.id === c.Id && (
									<pre ref={(el) => { if (el) el.scrollTop = el.scrollHeight; }} className="max-h-64 overflow-auto rounded-lg bg-ink/5 p-3 font-mono text-[11.5px] leading-snug whitespace-pre-wrap text-muted">{logs.text.trim() || "(no output)"}</pre>
								)}
							</li>
						);
					})}
				</ul>
			) : <Empty title={list.length ? "No running containers" : "No containers"}>{list.length ? "Show stopped to see the others." : "Containers started on this machine show here."}</Empty>}
		</>
	);
}

const nameOf = (c: DockerContainer) => c.Names[0]?.replace(/^\//, "") || c.Id.slice(0, 12);

/** A shell in container `c`, in a guest terminal (kwrun to its machine, which must be one of this boot's nodes). */
async function shellInto(m: Machine, c: DockerContainer): Promise<void> {
	const t = KW.windows;
	if (!t) { KW.ui?.toast("Terminals open once the system has started"); return; }
	try {
		await t.open({ name: `${nameOf(c)} on ${m.name}`, file: "/bin/sh", args: ["-c", `exec kwrun --on ${m.name} docker exec -it ${c.Id.slice(0, 12)} sh -c 'command -v bash >/dev/null && exec bash || exec sh'`], window: "new" });
	} catch (e) {
		toastErr(`Terminal in ${nameOf(c)}`)(e);
	}
}

// ---- Settings --------------------------------------------------------------------------

function Settings({ m }: { m: Machine }) {
	const o = m.offer;
	const total = o?.cores ?? m.head?.cores ?? 0;
	const mode = m.use.cores === "0" ? "none" : m.use.cores === "" ? "all" : "some";
	const [count, setCount] = useState(mode === "some" ? m.use.cores : String(Math.max(1, Math.min(4, total))));
	const [token, setTok] = useState("");
	// Unknown until it answers: a GPU chosen before stays choosable.
	const hasGpu = !!(o?.gpuVk || o?.gpuGl || m.head?.gpuVk || m.head?.gpuGl) || (!o && !m.head && m.use.gpu);
	const setMode = (v: string) => setUse(m, { cores: v === "none" ? "0" : v === "all" ? "" : count, gpu: m.use.gpu });
	return (
		<>
			<Card title="Use for this system">
				<fieldset className="flex flex-col gap-2.5">
					<legend className="sr-only">Cores</legend>
					<p className="text-[12.5px] text-muted">Its cores run your guest's programs as extra CPUs; its memory backs them.</p>
					{(["none", "some", "all"] as const).map((v) => (
						<label key={v} className="flex items-center gap-2.5 text-[13px]">
							<input type="radio" name={`cores-${m.id}`} checked={mode === v} onChange={() => setMode(v)} />
							{v === "none" ? "No cores" : v === "all" ? `All its free cores${total ? ` (up to ${total})` : ""}` : (
								<span className="flex items-center gap-2">
									<input type="number" min={1} max={total || undefined} value={count} aria-label="Cores" className="field h-7 w-16 px-2 text-[13px] tabular-nums"
										onFocus={() => mode !== "some" && setUse(m, { cores: count, gpu: m.use.gpu })}
										onChange={(e) => { const v2 = e.target.value.replace(/\D/g, ""); setCount(v2); if (v2) setUse(m, { cores: v2, gpu: m.use.gpu }); }} />
									cores
								</span>
							)}
						</label>
					))}
				</fieldset>
				<div className="mt-4 border-t border-line pt-4">
					<label className={`flex items-start gap-2.5 text-[13px] ${hasGpu ? "" : "opacity-50"}`}>
						<input type="checkbox" className="mt-0.5" disabled={!hasGpu} checked={m.use.gpu} onChange={(e) => setUse(m, { cores: m.use.cores, gpu: e.target.checked })} />
						<span>Use its GPU<span className="block text-[12.5px] text-muted">{hasGpu ? "It renders your guest's Vulkan and OpenGL instead of this browser, and nvidia-smi shows it." : o || m.head ? "This machine offers no GPU." : "Known once it answers."}</span></span>
					</label>
				</div>
			</Card>
			<Card title="Access">
				<form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); if (!token.trim()) return; setToken(m, token.trim()); setTok(""); KW.ui?.toast(`New token saved for ${m.name}`); void refresh(); }}>
					<label htmlFor={`tok-${m.id}`} className="text-[12.5px] text-muted">{m.source === "head" ? "The head gives this machine's token; a new one here is ignored." : "Token (the token= of its kwnode.toml)"}</label>
					<div className="flex gap-2">
						<input id={`tok-${m.id}`} type="password" autoComplete="off" spellCheck={false} disabled={m.source === "head"} value={token} onChange={(e) => setTok(e.target.value)}
							placeholder={m.state === "refused" ? "Enter its token" : "Unchanged"} className="field h-8 min-w-0 flex-1 px-2.5 text-[13px]" />
						<button type="submit" className="btn btn-sm" disabled={m.source === "head" || !token.trim()}>Save</button>
					</div>
				</form>
			</Card>
			<Card title="Remove">
				{m.source === "head" ? <p className="text-[12.5px] text-muted">The head ({machines$.get().head?.name}) lists this machine. Remove it from the head's kwhead.toml, or remove the head.</p> : (
					<div className="flex items-center gap-3">
						<p className="flex-1 text-[12.5px] text-muted">This system stops using it at the next boot. Nothing on the machine changes.</p>
						<button type="button" className="btn btn-sm btn-danger" onClick={() => void (async () => {
							if (!await KW.ui?.ask({ title: `remove ${m.name}`, msg: `${m.name} leaves your machines. Its apps leave the menus; its cores, GPU and volumes stop at the next boot.`, ok: "Remove", danger: true })) return;
							removeMachine(m);
							wm.close(machineWinId(m.id));
						})()}>Remove machine</button>
					</div>
				)}
			</Card>
		</>
	);
}

// ---- the head --------------------------------------------------------------------------

function HeadWindow() {
	const st = useMachines();
	const h = st.head;
	const [token, setTok] = useState("");
	if (!h) return <div className="p-6"><Empty title="No head">It was removed.</Empty></div>;
	const theirs = st.list.filter((m) => m.source === "head");
	return (
		<div className="flex h-full min-h-0 flex-col bg-bg font-sans text-fg">
			<header className="flex flex-none items-center gap-3.5 border-b border-line px-5 pt-4 pb-3">
				<Tile icon={machineIcon("head", h.state)} colors={machineColors("head", h.state)} />
				<div className="min-w-0 flex-1">
					<h2 className="truncate text-[17px] font-semibold tracking-tight">{h.name}</h2>
					<p className="truncate text-[12.5px] text-muted">Head · keeps your machines · {h.host}</p>
				</div>
				<StatePill state={h.state} />
			</header>
			<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-5 pt-4 pb-6">
				<RebootBanner />
				{h.state === "refused" && <Banner tone="err" title="It refused this tab">{h.error}</Banner>}
				{h.state === "offline" && <Banner tone="warn" title="Not reachable" action={<button type="button" className="btn btn-sm" onClick={() => void refresh()}>Try again</button>}>{h.error}</Banner>}
				<Card title="Its machines" aside={plural(theirs.length, "machine")}>
					{theirs.length ? (
						<ul className="-mx-2 flex flex-col">
							{theirs.map((m) => (
								<li key={m.id}>
									<button type="button" onClick={() => openMachine(m.id)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-ink/6">
										<Tile icon={machineIcon(m.kind, m.state)} colors={machineColors(m.kind, m.state)} size={30} />
										<span className="min-w-0 flex-1">
											<span className="block truncate text-[13px]">{m.name}</span>
											<span className="block truncate text-[12px] text-faint">{machineKindWord(m.kind)}{m.head ? ` · ${plural(m.head.coresFree, "core")} free of ${m.head.cores}` : ""}</span>
										</span>
										<span className="text-[12px] text-muted">{STATE_WORD[m.state]}</span>
									</button>
								</li>
							))}
						</ul>
					) : <p className="text-[12.5px] text-muted">{h.state === "online" ? "It keeps no machines yet: list them in its kwhead.toml." : "They show once it answers."}</p>}
				</Card>
				<Card title="Access">
					<form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (!token.trim()) return; const why = setHead(`${h.url.split("#")[0]}`, token.trim()); if (why) KW.ui?.toast(why); setTok(""); void refresh(); }}>
						<input type="password" autoComplete="off" aria-label="Head token" value={token} onChange={(e) => setTok(e.target.value)} placeholder="New token" className="field h-8 min-w-0 flex-1 px-2.5 text-[13px]" />
						<button type="submit" className="btn btn-sm" disabled={!token.trim()}>Save</button>
					</form>
				</Card>
				<Card title="Remove">
					<div className="flex items-center gap-3">
						<p className="flex-1 text-[12.5px] text-muted">Its machines leave your list. The head and its machines keep running.</p>
						<button type="button" className="btn btn-sm btn-danger" onClick={() => void (async () => {
							if (!await KW.ui?.ask({ title: `remove ${h.name}`, msg: "The head and every machine it lists leave your machines at the next boot.", ok: "Remove", danger: true })) return;
							setHead("", "");
							wm.close(machineWinId("head"));
						})()}>Remove head</button>
					</div>
				</Card>
			</div>
		</div>
	);
}

// ---- Add a machine ---------------------------------------------------------------------

function AddMachine({ url: initial }: { url?: string }) {
	const st = useMachines();
	const [kind, setKind] = useState<"node" | "head">("node");
	const [url, setUrl] = useState(initial ?? "");
	const [token, setTok] = useState("");
	const [why, setWhy] = useState("");
	const [busy, setBusy] = useState(false);
	const tokenRef = useRef<HTMLInputElement>(null);
	useEffect(() => { if (initial) tokenRef.current?.focus(); }, [initial]);
	const typed = url.trim() && !/^wss?:\/\//.test(url.trim()) ? `ws://${url.trim()}${/:\d+/.test(url) ? "" : ":7443"}/` : url.trim();
	const blocker = typed ? nodeBlocker(joinNodeUrl(typed, "x")) : null;
	const submit = async () => {
		setWhy("");
		if (!typed) return setWhy("Enter its address");
		if (kind === "head" && st.head) return setWhy(`You already have a head (${st.head.name}): remove it first`);
		setBusy(true);
		const err = kind === "head" ? setHead(typed, token) : addMachine(typed, token);
		if (err) { setBusy(false); return setWhy(err); }
		await refresh();
		setBusy(false);
		wm.close("machine-add");
		if (kind === "head") openMachine("head");
		else {
			const m = machines$.get().list.find((x) => x.host === nodeHost(typed));
			if (m) openMachine(m.id, m.state === "online" ? "settings" : undefined);
		}
	};
	return (
		<div className="flex h-full min-h-0 flex-col gap-5 overflow-auto bg-bg px-6 pt-5 pb-6 font-sans text-fg">
			<div>
				<h2 className="text-[17px] font-semibold tracking-tight">Add a machine</h2>
				<p className="mt-1 text-[12.5px] text-muted">A computer running kwnode lends this system its cores, GPU, apps, disks and Docker. A head keeps several and lists them all.</p>
			</div>
			<div role="radiogroup" aria-label="What to add" className="grid grid-cols-2 gap-2">
				{([["node", "A machine", "One computer running kwnode"], ["head", "A head", "kwhead: all the machines it keeps"]] as const).map(([v, t, d]) => (
					<button key={v} type="button" role="radio" aria-checked={kind === v} onClick={() => setKind(v)}
						className="rounded-xl border border-line px-3.5 py-3 text-left transition-colors hover:bg-ink/4 aria-checked:border-accent aria-checked:bg-accent/8">
						<span className="block text-[13px] font-medium">{t}</span>
						<span className="block text-[12px] text-muted">{d}</span>
					</button>
				))}
			</div>
			<form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
				<label className="flex flex-col gap-1.5 text-[12.5px] text-muted">
					Address
					<input type="text" inputMode="url" autoCapitalize="off" autoComplete="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)}
						placeholder={kind === "head" ? "ws://head:7450/" : "ws://studio:7443/ or studio"} aria-invalid={!!blocker} className="field h-9 px-3 text-[13px]" />
					{blocker && <span className="text-[12px] text-err">{blocker}</span>}
				</label>
				<label className="flex flex-col gap-1.5 text-[12.5px] text-muted">
					Token
					<input ref={tokenRef} type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setTok(e.target.value)} placeholder={`The token= of its ${kind === "head" ? "kwhead" : "kwnode"}.toml`} className="field h-9 px-3 text-[13px]" />
				</label>
				{why && <p role="alert" className="text-[12.5px] text-err">{why}</p>}
				<div className="flex items-center gap-3">
					<button type="submit" className="btn btn-primary" disabled={busy || !typed || !!blocker}>{busy ? "Checking…" : kind === "head" ? "Add head" : "Add machine"}</button>
					<span className="text-[12px] text-faint">It is checked now; its cores and GPU are used once you choose them.</span>
				</div>
			</form>
			{st.offers.length > 0 && (
				<section>
					<h3 className="mb-2 text-[12px] font-medium text-faint">Found on your tailnet</h3>
					<ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
						{st.offers.map((x) => (
							<li key={x.url} className="flex items-center gap-3 px-3.5 py-2.5">
								<div className="min-w-0 flex-1">
									<p className="truncate text-[13px]">{x.name}</p>
									<p className="truncate font-mono text-[11.5px] text-faint">{x.address}</p>
								</div>
								<button type="button" className="btn btn-sm" onClick={() => { setKind("node"); setUrl(x.url); tokenRef.current?.focus(); }}>Use</button>
							</li>
						))}
					</ul>
					<p className="mt-2 text-[12px] text-faint">These answer as kwnodes; each needs its token.</p>
				</section>
			)}
		</div>
	);
}
