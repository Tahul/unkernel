// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// macOS apps and simulators of a resource machine as windows of the page's
// desktop (node/DISPLAY.md, node/README.md macOS nodes): each macOS node
// that shows apps reaches here through createKernel's onNodeDisplay
// (boot.ts; on this thread in worker mode too) and, while its toggle is on
// (Settings, Machine: page preference `kw.mac-apps`, applied at once, not a
// setting), has one session (the SDK's DisplaySession), kept across reloads
// by its id (`kw.mac-session-<node>`), so a reload resumes the Mac's apps.
// - The display: the workspace's size in CSS px as points, at
//   devicePixelRatio (2 from 1.5 up, else 1); DISPLAY_SET follows the
//   workspace 300 ms after it settles. Display origin = workspace origin.
// - Coherence: stream 0 (the whole display) is decoded by a VideoDecoder
//   (hardware preferred, optimizeForLatency) into a surface canvas the
//   display's size in pixels; TILEs are drawn over it until a later
//   VIDEO_FRAME's dirty rectangle touches them (by their order of arrival).
//   Each Mac window (WINDOWS) shows its rectangle of the surface in a canvas
//   of its own, repainted once per animation frame after a change: kinds
//   normal, panel and modal are WM windows (id mac-<node>-<window>, kind
//   "mac", frame "none": the Mac draws its title bar; rounded corners
//   clipped as macOS 26's, style.css), placed at the Mac's coordinates;
//   menu, popover, tooltip, sheet and menubar are drawn undecorated where
//   the Mac put them, in #mac-layer above the windows, while a window of
//   the session has the focus.
// - Layout both ways: WINDOWS is the truth (the geometry applied, a
//   minimized state followed, the z-order kept front to back while a Mac
//   window has the focus); moving, resizing (the WM's edges, tiles,
//   maximize), raising, minimizing and closing a window in the tab send
//   WINDOW_OP (moves at most once per frame), and the Mac's next WINDOWS
//   settles it. A window's own title bar drags it on the Mac.
// - Input while a Mac window has the focus (a hidden textarea, the session's
//   key sink, holds the DOM focus): the pointer at display points (workspace
//   coordinates; through the canvas's box where the window is drawn other
//   than the Mac has it: compact mode), buttons with click counts, wheel
//   deltas in points with phases (an event after 150 ms quiet begins,
//   ended 150 ms after the last; mouse notches without phases),
//   Ctrl+wheel as magnify; keys as HID usages by KeyboardEvent.code with
//   the modifiers (Ctrl and ⌘ swapped where the host is not Apple's, so
//   Ctrl-C copies there), modifier keys alone as `modifiers`; an input
//   method's composition as `text`. ⌘V takes the browser's paste (its
//   clipboardData: no permission asked) to CLIPBOARD first, then sends the
//   key; the Mac's CLIPBOARD goes to navigator.clipboard (text, HTML, PNG).
//   Keys the browser keeps (⌘Q, ⌘W, ⌘T, ⌘N, ⌘Tab) do not reach the Mac
//   unless the page is in full screen (navigator.keyboard.lock()); the
//   page's ⌘J and ⌘K stay the page's.
// - CURSOR is the CSS cursor of every Mac canvas (image-set at its scale).
// - AUDIO: Opus through an AudioDecoder into the SDK's createAudioOut(),
//   one per stream.
// - The Applications window (id maclaunch-<node>) lists APPS with their
//   icons and SIMS; a simulator opens (SIM_OPEN) as a WM window (id
//   macsim-<node>-<udid>) sized to the device's points, a toolbar (Home,
//   Lock, volume, App switcher) above its picture; pointers there are
//   baguette touches (two pointers, or Ctrl+wheel as a pinch: touch2-*),
//   the wheel scrolls, keys go by code; closing it sends SIM_CLOSE.
// - KW.mac is the tests' handle (state(), open()).
import type { AppMeta } from "./apps/types.ts";
import { KW } from "./kw.ts";
import { store } from "./prefs.ts";
import {
	MOD, MODIFIER_CODES, PHASE, SOUND_FORMAT_S16_LE, createAudioOut, hidUsage,
	type AudioOut, type DisplayApp, type DisplayInput, type DisplaySession, type DisplaySim, type DisplayVideoConfig, type DisplayWindow, type NodeDisplay,
} from "./sdk.ts";
import { APPLE, desktop, drawnGeom, wm, wm$ } from "./wm.ts";

const MAC: AppMeta = { id: "mac", title: "Mac app", glyph: "" };
const SIM: AppMeta = { id: "macsim", title: "Simulator", glyph: "" };
const LAUNCHER: AppMeta = { id: "maclaunch", title: "Applications", glyph: "" };
/** Drawn in #mac-layer, undecorated (see the top). */
const OVERLAY = new Set(["menu", "popover", "tooltip", "sheet", "menubar"]);
const RESIZE_MS = 300, QUIET_MS = 150, CLICK_MS = 500, CLICK_PX = 4, RETRY_MS = 3000, PING_MS = 2000;
/** Line and page wheel deltas in points. */
const LINE_PT = 16;

type Geom = { x: number; y: number; w: number; h: number };
const near = (a: Geom, b: Geom) => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.w - b.w) <= 1 && Math.abs(a.h - b.h) <= 1;
const intersects = (a: Geom, b: Geom) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const safeId = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");

// ---- preferences -------------------------------------------------------------------

/** The nodes whose apps are on (`kw.mac-apps`, a JSON list of names). */
function enabledNodes(): Set<string> {
	try {
		const v = JSON.parse(store("mac-apps") ?? "[]") as unknown;
		return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

function sessionId(node: string): string {
	const k = `mac-session-${node}`;
	let id = store(k);
	if (!id) store(k, (id = crypto.randomUUID()));
	return id;
}

// ---- the nodes (Settings' list) ------------------------------------------------------

/** A macOS node as Settings shows it. */
export interface MacNodeInfo { node: string; enabled: boolean; state: "off" | "connecting" | "on" | "error"; transport: string; error: string }

const nodes = new Map<string, MacNode>();
const listeners = new Set<() => void>();
let snapshot: MacNodeInfo[] = [];
const changed = () => {
	snapshot = [...nodes.values()].map((n) => n.info());
	for (const f of listeners) f();
};
/** For useSyncExternalStore (Options.tsx). */
export const macNodes$ = {
	subscribe: (f: () => void) => { listeners.add(f); return () => listeners.delete(f); },
	get: () => snapshot,
};

/** createKernel's onNodeDisplay (see the top). */
export function onNodeDisplay(d: NodeDisplay): void {
	nodes.get(d.node)?.stop();
	const n = new MacNode(d);
	nodes.set(d.node, n);
	d.onWant = () => n.start(true);
	if (enabledNodes().has(d.node)) void n.start(false).catch(() => {});
	changed();
}

/** Settings' toggle: on opens the session and its Applications window, off ends it. */
export function setMacApps(node: string, on: boolean): void {
	const set = enabledNodes();
	if (on) set.add(node);
	else set.delete(node);
	store("mac-apps", JSON.stringify([...set]));
	const n = nodes.get(node);
	if (!n) return changed();
	if (on) void n.start(true).then(() => n.showLauncher(), () => {});
	else n.stop();
	changed();
}

/** Opens node's Applications window (its session first). */
export function showMacApps(node: string): void {
	const n = nodes.get(node);
	if (n) void n.start(true).then(() => n.showLauncher(), (e: Error) => KW.ui?.toast(`${node}: ${e.message}`));
}

class MacNode {
	readonly d: NodeDisplay;
	session: MacSession | null = null;
	#starting: Promise<DisplaySession> | null = null;
	#stopped = false;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#wait = RETRY_MS;
	error = "";

	constructor(d: NodeDisplay) {
		this.d = d;
	}

	info(): MacNodeInfo {
		const s = this.session;
		return {
			node: this.d.node, enabled: enabledNodes().has(this.d.node), error: this.error,
			state: s?.s ? "on" : this.#starting ? "connecting" : this.error ? "error" : "off", transport: s?.s.transport ?? "",
		};
	}

	/** The session, opened if none is (`now`: also while the toggle is off: the guest asked). */
	start(now: boolean): Promise<DisplaySession> {
		if (this.session) return Promise.resolve(this.session.s);
		if (this.#starting) return this.#starting;
		if (!now && !enabledNodes().has(this.d.node)) return Promise.reject(new Error("off"));
		this.#stopped = false;
		clearTimeout(this.#retry);
		const area = wm$.get().area;
		const width = Math.max(320, Math.round(area.w || innerWidth)), height = Math.max(240, Math.round(area.h || innerHeight - 64));
		this.#starting = (async () => {
			const codecs = await decodableCodecs();
			const s = await this.d.open({ session: sessionId(this.d.node), width, height, scale: devicePixelRatio >= 1.5 ? 2 : 1, fps: 60, codecs });
			await s.ready;
			return s;
		})();
		changed();
		return this.#starting.then((s) => {
			this.#starting = null;
			this.error = "";
			this.#wait = RETRY_MS;
			this.session = new MacSession(this, s);
			void s.closed.then((end) => {
				this.session?.dispose();
				this.session = null;
				this.error = end.error ?? "";
				changed();
				// Lost (kwdisplay or the node went): again while the toggle is on, the same session id (resumed).
				if (!this.#stopped && enabledNodes().has(this.d.node)) this.#again();
			});
			changed();
			return s;
		}, (e: Error) => {
			this.#starting = null;
			this.error = e.message;
			changed();
			if (!this.#stopped && enabledNodes().has(this.d.node)) this.#again();
			throw e;
		});
	}

	#again(): void {
		clearTimeout(this.#retry);
		this.#retry = setTimeout(() => void this.start(false).catch(() => {}), this.#wait);
		this.#wait = Math.min(this.#wait * 2, 30_000);
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#retry);
		this.session?.s.close();
		if (wm.get(`maclaunch-${safeId(this.d.node)}`)) wm.remove(`maclaunch-${safeId(this.d.node)}`);
	}

	showLauncher(): void {
		this.session?.showLauncher();
	}
}

/** The codecs this browser decodes, HEVC first where it does. */
async function decodableCodecs(): Promise<string[]> {
	const hevc = await VideoDecoder.isConfigSupported({ codec: "hvc1.1.6.L123.B0", codedWidth: 1920, codedHeight: 1080 }).then((r) => !!r.supported, () => false);
	return hevc ? ["hevc", "h264"] : ["h264"];
}

// ---- video -------------------------------------------------------------------------

/**
 * One stream's VideoDecoder (hardware preferred, optimizeForLatency). Frames
 * wait for the configuration; deltas before the first key frame are
 * dropped; a decoder that fails is made again and asks KEYFRAME.
 */
class StreamDecoder {
	#dec: VideoDecoder | null = null;
	#cfg: VideoDecoderConfig | null = null;
	// Frames before the configuration (on another transport than VIDEO_CONFIG,
	// WebTransport's may come first) wait for it.
	#waiting: EncodedVideoChunk[] | null = [];
	#keyed = false;
	/** A key frame asked for, not yet come (deltas without one ask once). */
	#asked = false;
	frames = 0;
	errors = 0;
	hardware = false;
	readonly #output: (f: VideoFrame) => void;
	readonly #keyframe: () => void;

	constructor(output: (f: VideoFrame) => void, keyframe: () => void) {
		this.#output = output;
		this.#keyframe = keyframe;
	}

	configure(c: DisplayVideoConfig): void {
		const base: VideoDecoderConfig = { codec: c.codec, codedWidth: c.codedWidth, codedHeight: c.codedHeight, optimizeForLatency: true, ...(c.description.length ? { description: c.description } : {}) };
		this.#waiting ??= [];
		this.#keyed = false;
		void (async () => {
			const hw = { ...base, hardwareAcceleration: "prefer-hardware" as const };
			this.hardware = !!(await VideoDecoder.isConfigSupported(hw).catch(() => null))?.supported;
			this.#cfg = this.hardware ? hw : base;
			this.#make();
			const w = this.#waiting ?? [];
			this.#waiting = null;
			for (const ch of w) this.#decode(ch);
		})();
	}

	#make(): void {
		if (this.#dec && this.#dec.state !== "closed") this.#dec.close();
		this.#dec = new VideoDecoder({
			output: (f) => { this.frames++; this.#output(f); },
			error: () => {
				this.errors++;
				this.#keyed = false;
				// Made again at the next frame; the Mac starts the stream over.
				this.#dec = null;
				this.#keyframe();
			},
		});
		this.#dec.configure(this.#cfg!);
	}

	decode(key: boolean, timestamp: number, data: Uint8Array): void {
		const ch = new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data });
		if (this.#waiting) this.#waiting.push(ch);
		else this.#decode(ch);
	}

	#decode(ch: EncodedVideoChunk): void {
		if (!this.#cfg) return;
		if (!this.#keyed && ch.type !== "key") {
			if (!this.#asked) this.#keyframe();
			this.#asked = true;
			return;
		}
		this.#keyed = true;
		this.#asked = false;
		if (!this.#dec || this.#dec.state === "closed") this.#make();
		try {
			this.#dec!.decode(ch);
		} catch {
			this.errors++;
			this.#keyed = false;
			this.#keyframe();
		}
	}

	get queued(): number {
		return this.#dec?.decodeQueueSize ?? 0;
	}

	close(): void {
		if (this.#dec && this.#dec.state !== "closed") this.#dec.close();
		this.#dec = null;
	}
}

// ---- a session ---------------------------------------------------------------------

/** A Mac window as the tab shows it. */
interface MacWin {
	mac: DisplayWindow;
	/** A WM window (else drawn in #mac-layer). */
	wmId: string | null;
	el: HTMLElement;
	canvas: HTMLCanvasElement;
	ctx: CanvasRenderingContext2D;
	/** The geometry last applied from the Mac or sent to it (drawn). */
	sent: Geom | null;
	painted: boolean;
}

interface Tile extends Geom { bitmap: ImageBitmap; seq: number }

class MacSession {
	readonly n: MacNode;
	readonly s: DisplaySession;
	readonly node: string;
	readonly root: HTMLElement;
	readonly overlay: HTMLElement;
	readonly sink: HTMLTextAreaElement;
	readonly surface = document.createElement("canvas");
	readonly sctx: CanvasRenderingContext2D;
	readonly wins = new Map<number, MacWin>();
	readonly decoders = new Map<number, StreamDecoder>();
	readonly configs = new Map<number, DisplayVideoConfig>();
	readonly sims = new Map<string, SimWin>();
	readonly audio = new Map<number, { dec: AudioDecoder; out: AudioOut }>();
	apps: DisplayApp[] = [];
	simList: DisplaySim[] = [];
	cursorCss = "default";
	#cursorUrl = "";
	#tiles: Tile[] = [];
	/** VIDEO_FRAMEs of stream 0 received (a tile's seq: frames before it), and each one's dirty rectangles by timestamp. */
	#seq = 0;
	#dirty = new Map<number, Geom[]>();
	/** The latest decoded frames' rectangles (seq), for tiles still decoding. */
	#recent: { seq: number; dirty: Geom[] }[] = [];
	#paint = 0;
	#applying = false;
	#unsub: (() => void)[] = [];
	#resizeT: ReturnType<typeof setTimeout> | undefined;
	#pinger: ReturnType<typeof setInterval>;
	#lastLaunch = 0;
	#clipText = "";
	frames = 0;

	constructor(n: MacNode, s: DisplaySession) {
		this.n = n;
		this.s = s;
		this.node = n.d.node;
		this.sctx = this.surface.getContext("2d", { alpha: false })!;
		this.root = document.createElement("div");
		this.root.className = "mac-session pointer-events-none absolute inset-0";
		this.root.dataset.node = this.node;
		this.overlay = document.createElement("div");
		this.overlay.className = "absolute inset-0";
		this.overlay.hidden = true;
		this.sink = document.createElement("textarea");
		this.sink.className = "mac-sink";
		this.sink.setAttribute("aria-label", `Keyboard of ${this.node}'s apps`);
		this.sink.autocapitalize = "off";
		this.sink.spellcheck = false;
		this.root.append(this.overlay, this.sink);
		(document.getElementById("mac-layer") ?? document.body).append(this.root);
		this.#keys();
		this.#size(s.welcome!);
		s.onWelcome = (w) => this.#size(w);
		s.onWindows = (ws) => this.#windows(ws);
		s.onVideoConfig = (c) => {
			this.configs.set(c.stream, c);
			this.#decoder(c.stream).configure(c);
		};
		s.onVideoFrame = (f) => {
			const d = this.#decoder(f.stream);
			if (f.stream === 0) {
				const seq = ++this.#seq;
				this.#dirty.set(seq, f.dirty.length ? f.dirty : [{ x: 0, y: 0, w: 1e9, h: 1e9 }]);
				d.decode(f.key, seq, f.data);
			} else d.decode(f.key, Math.round(f.captured * 1000), f.data);
		};
		s.onTile = (t) => {
			if (t.stream !== 0 || t.format !== 1) return;
			const seq = this.#seq;
			void createImageBitmap(new Blob([t.data as Uint8Array<ArrayBuffer>], { type: "image/png" })).then((bitmap) => {
				const r = { x: t.x, y: t.y, w: t.w, h: t.h };
				// A frame decoded since that touched it: already stale.
				if (this.#recent.some((x) => x.seq > seq && x.dirty.some((d) => intersects(d, r)))) return bitmap.close();
				this.#tiles.push({ ...r, bitmap, seq });
				this.sctx.drawImage(bitmap, t.x, t.y, t.w, t.h);
				this.#schedule();
			}, () => {});
		};
		s.onCursor = (c) => {
			if (this.#cursorUrl) URL.revokeObjectURL(this.#cursorUrl);
			this.#cursorUrl = "";
			if (!c.shown) this.cursorCss = "none";
			else {
				const u = (this.#cursorUrl = URL.createObjectURL(new Blob([c.png as Uint8Array<ArrayBuffer>], { type: "image/png" })));
				const set = `image-set(url("${u}") ${c.scale}x) ${c.hotX} ${c.hotY}, default`;
				this.cursorCss = CSS.supports("cursor", set) ? set : `url("${u}") ${c.hotX} ${c.hotY}, default`;
			}
			for (const w of this.wins.values()) w.canvas.style.cursor = this.cursorCss;
		};
		s.onClipboard = (c) => void this.#toHost(c.items);
		s.onAudio = (a) => this.#audio(a.stream, a.captured, a.data);
		s.onApps = (a) => { this.apps = a; this.#renderLauncher(); };
		s.onSims = (l) => { this.simList = l; this.#renderLauncher(); };
		s.onSimWindow = (w) => {
			if ("error" in w) return KW.ui?.toast(`${this.node}: simulator: ${w.error}`);
			const old = this.sims.get(w.udid);
			if (old) old.update(w);
			else this.sims.set(w.udid, new SimWin(this, w));
		};
		s.onLaunched = (l) => { if ("error" in l && l.error !== "running elsewhere") KW.ui?.toast(`${this.node}: ${l.error}`); };
		s.onError = (m) => KW.ui?.toast(`${this.node}: ${m}`);
		s.onTransport = () => changed();
		this.#pinger = setInterval(() => s.ping(), PING_MS);
		s.ping();
		this.#unsub.push(wm$.subscribe(() => this.#wmChanged()));
		this.#unsub.push(desktop.wm.drag$.subscribe(() => { if (!desktop.wm.drag$.get().drag) this.#wmChanged(true); }));
		const onFocus = () => { if (this.#macFocused()) this.#lockKeys(); };
		addEventListener("fullscreenchange", onFocus);
		this.#unsub.push(() => removeEventListener("fullscreenchange", onFocus));
		if (s.welcome?.features.includes("apps")) void s.apps().catch(() => {});
		if (s.welcome?.features.includes("sims")) void s.sims().catch(() => {});
	}

	get scale(): number {
		return this.s.welcome?.display.scale ?? 1;
	}

	#size(w: { display: { width: number; height: number; scale: number } }): void {
		const pw = Math.round(w.display.width * w.display.scale), ph = Math.round(w.display.height * w.display.scale);
		if (this.surface.width !== pw || this.surface.height !== ph) {
			this.surface.width = pw;
			this.surface.height = ph;
		}
	}

	#decoder(stream: number): StreamDecoder {
		let d = this.decoders.get(stream);
		if (!d) {
			d = new StreamDecoder((f) => this.#frame(stream, f), () => this.s.keyframe(stream));
			this.decoders.set(stream, d);
		}
		return d;
	}

	#frame(stream: number, f: VideoFrame): void {
		if (stream !== 0) {
			for (const sim of this.sims.values()) if (sim.stream === stream) sim.draw(f);
			f.close();
			return;
		}
		this.frames++;
		const seq = f.timestamp;
		const dirty = this.#dirty.get(seq) ?? [];
		for (const k of this.#dirty.keys()) if (k <= seq) this.#dirty.delete(k);
		if (this.surface.width !== f.displayWidth || this.surface.height !== f.displayHeight) {
			this.surface.width = f.displayWidth;
			this.surface.height = f.displayHeight;
		}
		this.sctx.drawImage(f, 0, 0);
		f.close();
		this.#recent.push({ seq, dirty });
		if (this.#recent.length > 32) this.#recent.shift();
		// Tiles that came before this frame and that it touched go; the others stay over it.
		this.#tiles = this.#tiles.filter((t) => {
			if (t.seq < seq && dirty.some((d) => intersects(d, t))) {
				t.bitmap.close();
				return false;
			}
			this.sctx.drawImage(t.bitmap, t.x, t.y, t.w, t.h);
			return true;
		});
		this.#schedule();
	}

	#schedule(): void {
		this.#paint ||= requestAnimationFrame(() => {
			this.#paint = 0;
			for (const w of this.wins.values()) this.#paintWin(w);
		});
	}

	#paintWin(w: MacWin): void {
		const k = this.scale, m = w.mac;
		const pw = Math.max(1, Math.round(m.w * k)), ph = Math.max(1, Math.round(m.h * k));
		if (w.canvas.width !== pw || w.canvas.height !== ph) {
			w.canvas.width = pw;
			w.canvas.height = ph;
		}
		w.canvas.style.width = `${m.w}px`;
		w.canvas.style.height = `${m.h}px`;
		w.ctx.drawImage(this.surface, Math.round(m.x * k), Math.round(m.y * k), pw, ph, 0, 0, pw, ph);
		w.painted = true;
	}

	// ---- windows ----

	#windows(list: DisplayWindow[]): void {
		const seen = new Set<number>();
		const focusedMine = this.#macFocused();
		const recent = performance.now() - this.#lastLaunch < 10_000;
		this.#applying = true;
		try {
			for (const [i, m] of list.entries()) {
				if (!(m.w >= 1 && m.h >= 1)) continue;
				seen.add(m.id);
				let w = this.wins.get(m.id);
				if (!w) {
					// Opened unfocused, each goes to the bottom: in the list's order (front to back) that is the Mac's z-order.
					w = this.#create(m, m.focused && (focusedMine || recent || !wm.focused()));
					this.wins.set(m.id, w);
				}
				const moved = !near(w.mac, m);
				w.mac = m;
				if (w.wmId) {
					const win = wm.get(w.wmId);
					if (win) {
						if (win.title !== (m.title || m.app)) wm.update(w.wmId, { title: m.title || m.app, meta: this.#meta(m) });
						if (m.minimized && !win.minimized) wm.minimize(w.wmId);
						else if (!m.minimized && win.minimized) wm.focus(w.wmId);
						if (moved || (w.sent && !near(w.sent, m))) this.#place(w);
					}
				} else {
					Object.assign(w.el.style, { left: `${m.x}px`, top: `${m.y}px`, width: `${m.w}px`, height: `${m.h}px`, zIndex: String(list.length - i) });
				}
				if (moved) w.painted = false;
			}
			for (const [id, w] of this.wins) {
				if (seen.has(id)) continue;
				this.wins.delete(id);
				if (w.wmId) { if (wm.get(w.wmId)) wm.remove(w.wmId); }
				else w.el.remove();
			}
			// The z-order, front to back, while a Mac window has the focus (focusing raises).
			if (this.#macFocused()) {
				const want = list.filter((m) => !m.minimized).map((m) => this.wins.get(m.id)?.wmId).filter((x): x is string => !!x && !!wm.get(x));
				const cur = [...wm$.get().order].reverse().filter((id) => want.includes(id));
				if (want.join() !== cur.join()) for (const id of [...want].reverse()) wm.focus(id);
			}
		} finally {
			this.#applying = false;
		}
		this.#overlayShown();
		this.#schedule();
	}

	#meta(m: DisplayWindow): AppMeta {
		const icon = this.apps.find((a) => a.bundle === m.bundle)?.icon;
		return { ...MAC, title: m.app || MAC.title, ...(icon ? { glyph: { src: `data:image/png;base64,${icon}` } } : {}) };
	}

	#create(m: DisplayWindow, focus: boolean): MacWin {
		const el = document.createElement("div");
		const canvas = document.createElement("canvas");
		canvas.className = "mac-canvas";
		canvas.style.cursor = this.cursorCss;
		el.append(canvas);
		const w: MacWin = { mac: m, wmId: null, el, canvas, ctx: canvas.getContext("2d", { alpha: false, desynchronized: true })!, sent: null, painted: false };
		this.#pointer(w);
		if (OVERLAY.has(m.kind)) {
			el.className = `mac-pop pointer-events-auto absolute overflow-hidden`;
			el.dataset.kind = m.kind;
			this.overlay.append(el);
			return w;
		}
		el.className = "mac-win absolute inset-0 overflow-hidden";
		const id = `mac-${safeId(this.node)}-${m.id}`;
		w.wmId = id;
		wm.open({
			id, appId: MAC.id, meta: this.#meta(m), title: m.title || m.app, frame: "none", content: el, dockId: `dock-${id}`,
			x: m.x, y: m.y, w: m.w, h: m.h, minW: 40, minH: 24,
			onClose: () => { this.s.windowOp(m.id, "close"); return false; },
			onFocus: () => {
				this.#overlayShown();
				if (this.#applying) return;
				this.s.windowOp(m.id, "raise");
				this.#focusSink();
			},
			onBlur: () => { this.#overlayShown(); this.#letGo(); },
			onVisible: () => {
				if (this.#applying) return;
				const win = wm.get(id), cur = this.wins.get(m.id);
				if (!win || !cur) return;
				if (win.minimized && !cur.mac.minimized) this.s.windowOp(m.id, "minimize");
				else if (!win.minimized && cur.mac.minimized) this.s.windowOp(m.id, "unminimize");
			},
		}, { focus });
		w.sent = drawnGeom(wm.get(id)!);
		return w;
	}

	/** The Mac's geometry onto WM window `w` (not while the user drags it). */
	#place(w: MacWin): void {
		const win = wm.get(w.wmId!);
		if (!win || desktop.wm.drag$.get().drag?.id === w.wmId) return;
		if (!near(drawnGeom(win), w.mac)) wm.resize(w.wmId!, { x: w.mac.x, y: w.mac.y, w: w.mac.w, h: w.mac.h });
		w.sent = drawnGeom(wm.get(w.wmId!)!);
	}

	#moveT = 0;
	/** The WM's state changed: geometry the user gave a window goes to the Mac (once a frame); after a drag, the Mac's is applied. */
	#wmChanged(dragEnded = false): void {
		if (this.#applying) return;
		this.#overlayShown();
		if (dragEnded) {
			for (const w of this.wins.values()) if (w.wmId) this.#applySoon(w);
		}
		this.#moveT ||= requestAnimationFrame(() => {
			this.#moveT = 0;
			for (const w of this.wins.values()) {
				if (!w.wmId) continue;
				const win = wm.get(w.wmId);
				if (!win || win.minimized) continue;
				const g = drawnGeom(win);
				if (w.sent && near(g, w.sent)) continue;
				w.sent = g;
				if (!near(g, w.mac)) this.s.windowOp(w.mac.id, "moveResize", g);
			}
		});
		clearTimeout(this.#resizeT);
		const a = wm$.get().area, d = this.s.welcome?.display;
		if (d && a.w > 0 && a.h > 0 && (Math.round(a.w) !== d.width || Math.round(a.h) !== d.height)) {
			this.#resizeT = setTimeout(() => this.s.setDisplay({ width: Math.round(a.w), height: Math.round(a.h) }), RESIZE_MS);
		}
	}

	#applySoon(w: MacWin): void {
		setTimeout(() => {
			this.#applying = true;
			try { this.#place(w); } finally { this.#applying = false; }
		}, 50);
	}

	/** A window of this session has the WM's focus. */
	#macFocused(): boolean {
		const f = wm.focused();
		return !!f && [...this.wins.values()].some((w) => w.wmId === f);
	}

	#overlayShown(): void {
		this.overlay.hidden = !this.#macFocused();
	}

	// ---- input ----

	/** A pointer's display point: workspace coordinates where the window is drawn as the Mac has it, else through its canvas's box. */
	#point(w: MacWin, e: { clientX: number; clientY: number }): [number, number] {
		const m = w.mac;
		const win = w.wmId ? wm.get(w.wmId) : null;
		if (!win || (!win.maximized && !wm$.get().compact && near(drawnGeom(win), m))) {
			const ws = this.root.getBoundingClientRect();
			return [e.clientX - ws.left, e.clientY - ws.top];
		}
		const r = w.canvas.getBoundingClientRect(), k = Math.min(r.width / m.w, r.height / m.h) || 1;
		return [m.x + (e.clientX - r.left - (r.width - m.w * k) / 2) / k, m.y + (e.clientY - r.top - (r.height - m.h * k) / 2) / k];
	}

	#clicks = { button: -1, at: 0, x: 0, y: 0, n: 0 };
	#down = new Set<number>();
	#wheel = { t: 0, phase: 0 as number, timer: undefined as ReturnType<typeof setTimeout> | undefined, magnify: false, x: 0, y: 0 };

	#pointer(w: MacWin): void {
		const c = w.canvas;
		// DOM buttons 0 main, 1 middle, 2 secondary: DISPLAY's 0 left, 2 middle, 1 right.
		const BUTTON = [0, 2, 1];
		c.addEventListener("pointermove", (e) => {
			const [x, y] = this.#point(w, e);
			this.s.input([{ type: "move", x, y, buttons: e.buttons & 7 }]);
		});
		c.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			c.setPointerCapture(e.pointerId);
			this.#focusSink();
			const b = BUTTON[e.button];
			if (b === undefined) return;
			const [x, y] = this.#point(w, e);
			const k = this.#clicks, now = performance.now();
			k.n = k.button === b && now - k.at < CLICK_MS && Math.hypot(x - k.x, y - k.y) <= CLICK_PX ? k.n + 1 : 1;
			Object.assign(k, { button: b, at: now, x, y });
			this.#down.add(b);
			this.s.input([{ type: "move", x, y, buttons: e.buttons & 7 }, { type: "button", button: b, down: true, clicks: k.n, x, y }]);
		});
		const up = (e: PointerEvent) => {
			const b = BUTTON[e.button];
			if (b === undefined || !this.#down.delete(b)) return;
			const [x, y] = this.#point(w, e);
			this.s.input([{ type: "button", button: b, down: false, clicks: this.#clicks.button === b ? this.#clicks.n : 1, x, y }]);
		};
		c.addEventListener("pointerup", up);
		c.addEventListener("pointercancel", () => this.#letGoButtons());
		c.addEventListener("mousedown", (e) => e.preventDefault());
		c.addEventListener("contextmenu", (e) => e.preventDefault());
		c.addEventListener("wheel", (e) => {
			e.preventDefault();
			const [x, y] = this.#point(w, e);
			const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PT : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? w.mac.h : 1;
			const dx = e.deltaX * unit, dy = e.deltaY * unit;
			const wh = this.#wheel, now = performance.now();
			const magnify = e.ctrlKey;
			// A mouse notch: whole lines, or a pixel step of 100 or 120 (Chrome, Windows), no phases.
			const notch = e.deltaMode === WheelEvent.DOM_DELTA_LINE || (!magnify && dx === 0 && (Math.abs(dy) === 100 || Math.abs(dy) === 120));
			if (notch) {
				this.s.input([{ type: "scroll", dx, dy, phase: PHASE.none, x, y }]);
				return;
			}
			const began = now - wh.t > QUIET_MS || wh.magnify !== magnify;
			if (began && wh.phase) this.#endWheel();
			wh.t = now;
			wh.magnify = magnify;
			wh.x = x;
			wh.y = y;
			const phase = began ? PHASE.began : PHASE.changed;
			wh.phase = phase;
			this.s.input([magnify ? { type: "gesture", gesture: 1, phase, amount: -dy / 100, x, y } : { type: "scroll", dx, dy, phase, x, y }]);
			clearTimeout(wh.timer);
			wh.timer = setTimeout(() => this.#endWheel(), QUIET_MS);
		}, { passive: false });
	}

	#endWheel(): void {
		const wh = this.#wheel;
		clearTimeout(wh.timer);
		if (!wh.phase) return;
		wh.phase = 0;
		this.s.input([wh.magnify ? { type: "gesture", gesture: 1, phase: PHASE.ended, amount: 0, x: wh.x, y: wh.y } : { type: "scroll", dx: 0, dy: 0, phase: PHASE.ended, x: wh.x, y: wh.y }]);
	}

	#letGoButtons(): void {
		const k = this.#clicks;
		for (const b of [...this.#down]) this.s.input([{ type: "button", button: b, down: false, clicks: 1, x: k.x, y: k.y }]);
		this.#down.clear();
	}

	#focusSink(): void {
		if (document.activeElement !== this.sink) this.sink.focus({ preventScroll: true });
		this.#lockKeys();
	}

	/** In full screen, the keys the browser keeps (⌘W, ⌘T, ⌘N...) reach the page (Keyboard Lock). */
	#lockKeys(): void {
		const kb = (navigator as { keyboard?: { lock?: () => Promise<void> } }).keyboard;
		if (document.fullscreenElement && kb?.lock) void kb.lock().catch(() => {});
	}

	#keysDown = new Set<number>();
	#mods = 0;
	#pasteT: ReturnType<typeof setTimeout> | undefined;

	/** The modifiers of `e`, Ctrl and ⌘ swapped where the host is not Apple's (see the top). */
	#modsOf(e: KeyboardEvent): number {
		const ctrl = APPLE ? e.ctrlKey : e.metaKey, cmd = APPLE ? e.metaKey : e.ctrlKey;
		return (e.shiftKey ? MOD.shift : 0) | (ctrl ? MOD.control : 0) | (e.altKey ? MOD.option : 0) | (cmd ? MOD.command : 0) | (e.getModifierState?.("CapsLock") ? MOD.capsLock : 0);
	}

	#letGo(): void {
		clearTimeout(this.#pasteT);
		const ev: DisplayInput[] = [...this.#keysDown].map((usage) => ({ type: "key", usage, down: false, modifiers: 0 }));
		if (this.#mods) ev.push({ type: "modifiers", modifiers: 0 });
		this.#keysDown.clear();
		this.#mods = 0;
		this.s.input(ev);
		this.#letGoButtons();
	}

	#keys(): void {
		const t = this.sink;
		let composing = false;
		t.addEventListener("compositionstart", () => { composing = true; });
		t.addEventListener("compositionend", (e) => {
			composing = false;
			if (e.data) this.s.input([{ type: "text", text: e.data }]);
			t.value = "";
		});
		// Text without keys of its own (an on-screen keyboard, dictation).
		t.addEventListener("input", (e) => {
			const ie = e as InputEvent;
			if (composing || ie.isComposing) return;
			if (ie.inputType === "insertText" && ie.data) this.s.input([{ type: "text", text: ie.data }]);
			t.value = "";
		});
		t.addEventListener("paste", (e) => {
			e.preventDefault();
			const items = clipboardItems(e.clipboardData);
			const send = () => {
				if (items.length) {
					this.#clipText = items.find((i) => i.type === "text/plain")?.data ?? this.#clipText;
					this.s.clipboard({ items });
				}
				this.#pasteKey();
			};
			void Promise.all(items.map((i) => i.pending)).then(send, send);
		});
		const onKey = (e: KeyboardEvent) => {
			if (composing || e.isComposing || e.keyCode === 229) return;
			const down = e.type === "keydown";
			const mods = this.#modsOf(e);
			e.stopPropagation();
			if (MODIFIER_CODES.has(e.code)) {
				e.preventDefault();
				if (mods !== this.#mods) {
					this.#mods = mods;
					this.s.input([{ type: "modifiers", modifiers: mods }]);
				}
				// No keyup comes for keys released while ⌘ is held (Apple): they go up with it.
				if (APPLE && !down && e.key === "Meta") for (const u of [...this.#keysDown]) { this.#keysDown.delete(u); this.s.input([{ type: "key", usage: u, down: false, modifiers: mods }]); }
				return;
			}
			const usage = hidUsage(e.code);
			if (!usage) return;
			// ⌘V: the browser's paste event brings the clipboard first (see the top).
			if (e.code === "KeyV" && mods & MOD.command && !(mods & (MOD.control | MOD.option))) {
				if (down) {
					this.#pasteMods = mods;
					clearTimeout(this.#pasteT);
					this.#pasteT = setTimeout(() => this.#pasteKey(), 100);
				}
				return;
			}
			e.preventDefault();
			if (down) this.#keysDown.add(usage);
			else if (!this.#keysDown.delete(usage)) return;
			this.s.input([{ type: "key", usage, down, modifiers: mods }]);
		};
		t.addEventListener("keydown", onKey);
		t.addEventListener("keyup", onKey);
		t.addEventListener("blur", () => this.#letGo());
	}

	#pasteMods: number = MOD.command;
	#pasteKey(): void {
		if (this.#pasteT === undefined) return;
		clearTimeout(this.#pasteT);
		this.#pasteT = undefined;
		const v = hidUsage("KeyV");
		this.s.input([{ type: "key", usage: v, down: true, modifiers: this.#pasteMods }, { type: "key", usage: v, down: false, modifiers: this.#pasteMods }]);
	}

	/** The Mac's clipboard onto the host's (needs the page's focus; else it waits for the next CLIPBOARD). */
	async #toHost(items: { type: string; data: string }[]): Promise<void> {
		const text = items.find((i) => i.type === "text/plain")?.data;
		if (text !== undefined && text === this.#clipText && items.length === 1) return;
		if (text !== undefined) this.#clipText = text;
		const cb = navigator.clipboard;
		if (!cb) return;
		try {
			if (typeof ClipboardItem === "function" && items.some((i) => i.type !== "text/plain")) {
				const parts: Record<string, Blob> = {};
				for (const i of items) {
					if (i.type === "image/png") parts[i.type] = new Blob([Uint8Array.from(atob(i.data), (ch) => ch.charCodeAt(0))], { type: i.type });
					else if (i.type === "text/plain" || i.type === "text/html") parts[i.type] = new Blob([i.data], { type: i.type });
				}
				await cb.write([new ClipboardItem(parts)]);
			} else if (text !== undefined) await cb.writeText(text);
		} catch {}
		hostClipboardLog.push(items.map((i) => i.type).join(","));
	}

	// ---- audio ----

	#audio(stream: number, captured: number, data: Uint8Array): void {
		if (typeof AudioDecoder !== "function") return;
		let a = this.audio.get(stream);
		if (!a) {
			const out = createAudioOut();
			const format = { rate: 48000, channels: 2, format: SOUND_FORMAT_S16_LE, frameBytes: 4 };
			for (const ev of ["open", "prepare", "start"] as const) out.onState?.({ open: true, playing: true, format }, ev);
			const dec = new AudioDecoder({
				output: (d) => {
					const ch = d.numberOfChannels, n = d.numberOfFrames;
					const planes = Array.from({ length: ch }, (_, i) => {
						const p = new Float32Array(n);
						d.copyTo(p, { planeIndex: i, format: "f32-planar" });
						return p;
					});
					d.close();
					const pcm = new Int16Array(n * 2);
					for (let f = 0; f < n; f++) for (let c = 0; c < 2; c++) pcm[f * 2 + c] = Math.max(-32768, Math.min(32767, Math.round((planes[Math.min(c, ch - 1)]![f] ?? 0) * 32767)));
					out.onChunk?.({ format, data: new Uint8Array(pcm.buffer), frames: n });
				},
				error: () => {},
			});
			dec.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
			this.audio.set(stream, (a = { dec, out }));
		}
		if (a.dec.state === "configured") a.dec.decode(new EncodedAudioChunk({ type: "key", timestamp: Math.round(captured * 1000), data }));
	}

	// ---- the Applications window ----

	#launcherEl: HTMLElement | null = null;

	showLauncher(): void {
		const id = `maclaunch-${safeId(this.node)}`;
		if (!this.#launcherEl) {
			this.#launcherEl = document.createElement("div");
			this.#launcherEl.className = "mac-launcher absolute inset-0 overflow-auto p-4";
		}
		this.#renderLauncher();
		if (this.s.welcome?.features.includes("apps")) void this.s.apps().catch(() => {});
		if (this.s.welcome?.features.includes("sims")) void this.s.sims().catch(() => {});
		if (wm.get(id)) return wm.focus(id);
		const a = wm$.get().area;
		const w = Math.min(720, Math.max(360, (a.w || innerWidth) - 80)), h = Math.min(560, Math.max(300, (a.h || innerHeight) - 80));
		wm.open({ id, appId: LAUNCHER.id, meta: LAUNCHER, title: `Applications on ${this.node}`, content: this.#launcherEl, dockId: `dock-${id}`, w, h, minW: 280, minH: 200 });
	}

	#renderLauncher(): void {
		const el = this.#launcherEl;
		if (!el) return;
		el.replaceChildren();
		const h = (title: string) => {
			const x = document.createElement("h3");
			x.className = "mb-2 mt-1 text-[11.5px] font-medium uppercase tracking-wide text-faint";
			x.textContent = title;
			return x;
		};
		el.append(h(`Apps (${this.apps.length})`));
		const grid = document.createElement("div");
		grid.className = "mac-apps grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2";
		for (const app of [...this.apps].sort((x, y) => x.name.localeCompare(y.name))) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "relative flex flex-col items-center gap-1 rounded-lg p-2 text-[12px] hover:bg-ink/8";
			b.title = app.bundle || app.path;
			b.dataset.bundle = app.bundle;
			const img = document.createElement("img");
			img.alt = "";
			img.width = img.height = 48;
			if (app.icon) img.src = `data:image/png;base64,${app.icon}`;
			const name = document.createElement("span");
			name.className = "w-full truncate text-center";
			name.textContent = app.name;
			b.append(img, name);
			if (app.running) {
				const dot = document.createElement("span");
				dot.className = "absolute bottom-0.5 h-1 w-1 rounded-full bg-fg";
				b.append(dot);
			}
			b.addEventListener("click", () => void this.launch(app.bundle || app.path));
			grid.append(b);
		}
		el.append(grid);
		if (!this.s.welcome?.features.includes("sims")) return;
		el.append(h(`Simulators (${this.simList.length})`));
		const list = document.createElement("div");
		list.className = "mac-sims flex flex-col gap-1";
		for (const sim of this.simList) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "flex items-center justify-between rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-ink/8";
			b.dataset.udid = sim.udid;
			b.textContent = `${sim.name} · ${sim.runtime}`;
			const st = document.createElement("span");
			st.className = "text-[11px] text-faint";
			st.textContent = sim.state;
			b.append(st);
			b.addEventListener("click", () => void this.s.simOpen(sim.udid, sim.state !== "Booted").catch((e: Error) => KW.ui?.toast(`${sim.name}: ${e.message}`)));
			list.append(b);
		}
		el.append(list);
	}

	/** LAUNCH; an app running elsewhere on the Mac moves here if the user says so. */
	async launch(app: string): Promise<void> {
		this.#lastLaunch = performance.now();
		try {
			await this.s.launch(app);
		} catch (e) {
			if ((e as Error).message !== "running elsewhere") return;
			if (await KW.ui?.ask({ title: "running elsewhere", msg: `${app} runs on ${this.node} outside this page. Move its windows here?`, ok: "Move here" })) {
				this.#lastLaunch = performance.now();
				await this.s.launch(app, { join: true }).catch((x: Error) => KW.ui?.toast(`${this.node}: ${x.message}`));
			}
		}
	}

	dispose(): void {
		clearInterval(this.#pinger);
		clearTimeout(this.#resizeT);
		cancelAnimationFrame(this.#paint);
		cancelAnimationFrame(this.#moveT);
		for (const u of this.#unsub) u();
		this.#applying = true;
		for (const w of this.wins.values()) if (w.wmId && wm.get(w.wmId)) wm.remove(w.wmId);
		this.wins.clear();
		for (const s of this.sims.values()) s.remove();
		this.sims.clear();
		for (const d of this.decoders.values()) d.close();
		for (const a of this.audio.values()) { if (a.dec.state !== "closed") a.dec.close(); void a.out.close(); }
		for (const t of this.#tiles) t.bitmap.close();
		if (this.#cursorUrl) URL.revokeObjectURL(this.#cursorUrl);
		this.root.remove();
	}

	state() {
		return {
			node: this.node, transport: this.s.transport, frames: this.frames, display: this.s.welcome?.display, tiles: this.#tiles.length,
			decoders: [...this.decoders].map(([stream, d]) => ({ stream, frames: d.frames, errors: d.errors, hardware: d.hardware, queued: d.queued })),
			windows: [...this.wins.values()].map((w) => {
				const win = w.wmId ? wm.get(w.wmId) : null;
				const box = (win ? document.getElementById(`win-${w.wmId}`) : w.el)?.getBoundingClientRect();
				const ws = this.root.getBoundingClientRect();
				return {
					id: w.mac.id, kind: w.mac.kind, title: w.mac.title, wmId: w.wmId, mac: { x: w.mac.x, y: w.mac.y, w: w.mac.w, h: w.mac.h },
					shown: box ? { x: box.left - ws.left, y: box.top - ws.top, w: box.width, h: box.height } : null, painted: w.painted,
					focused: !!w.wmId && wm.focused() === w.wmId, visible: w.wmId ? !!win && !win.minimized : !this.overlay.hidden,
				};
			}),
			order: [...wm$.get().order].reverse().filter((id) => id.startsWith(`mac-${safeId(this.node)}-`)),
			sims: [...this.sims.keys()], apps: this.apps.length, cursor: this.cursorCss,
		};
	}
}

/** A paste's items as CLIPBOARD's (text/plain, text/html; image/png in base64, read before `pending` resolves). */
function clipboardItems(dt: DataTransfer | null): { type: string; data: string; pending?: Promise<void> }[] {
	if (!dt) return [];
	const out: { type: string; data: string; pending?: Promise<void> }[] = [];
	for (const type of ["text/plain", "text/html"]) {
		const v = dt.getData(type);
		if (v) out.push({ type, data: v });
	}
	const png = [...dt.files].find((f) => f.type === "image/png");
	if (png) {
		const item = { type: "image/png", data: "", pending: undefined as Promise<void> | undefined };
		item.pending = png.arrayBuffer().then((b) => {
			let s = "";
			const u = new Uint8Array(b);
			for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
			item.data = btoa(s);
		});
		out.push(item);
	}
	return out;
}

/** What went to the host's clipboard (types), for tests. */
const hostClipboardLog: string[] = [];

// ---- a simulator -------------------------------------------------------------------

/** baguette's buttons on the toolbar (its `input` protocol's names). */
const SIM_BUTTONS: [string, string][] = [["home", "Home"], ["lock", "Lock"], ["volume-up", "Volume up"], ["volume-down", "Volume down"], ["app-switcher", "App switcher"]];
const SIM_BAR_H = 34, SIM_TITLE_H = 34, SIM_MARGIN = 32;

class SimWin {
	readonly m: MacSession;
	udid: string;
	stream: number;
	width: number;
	height: number;
	readonly id: string;
	readonly el: HTMLElement;
	readonly canvas: HTMLCanvasElement;
	readonly ctx: CanvasRenderingContext2D;
	readonly sink: HTMLTextAreaElement;
	#touches = new Map<number, [number, number]>();
	#two = false;
	#pinch: { spread: number; x: number; y: number; t: ReturnType<typeof setTimeout> | undefined } | null = null;
	frames = 0;
	readonly sent: Record<string, unknown>[] = [];

	constructor(m: MacSession, w: { udid: string; stream: number; width: number; height: number; scale: number; title: string }) {
		this.m = m;
		this.udid = w.udid;
		this.stream = w.stream;
		this.width = w.width;
		this.height = w.height;
		this.id = `macsim-${safeId(m.node)}-${safeId(w.udid)}`;
		this.el = document.createElement("div");
		this.el.className = "mac-sim absolute inset-0 flex flex-col bg-black";
		const bar = document.createElement("div");
		bar.className = "flex flex-none items-center gap-1 px-2 text-[11.5px]";
		bar.style.height = `${SIM_BAR_H}px`;
		for (const [button, label] of SIM_BUTTONS) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "btn btn-sm";
			b.textContent = label;
			b.dataset.button = button;
			b.addEventListener("click", () => this.#send({ type: "button", button }));
			bar.append(b);
		}
		this.canvas = document.createElement("canvas");
		this.canvas.className = "min-h-0 w-full flex-1 touch-none object-contain";
		this.ctx = this.canvas.getContext("2d", { alpha: false })!;
		this.sink = document.createElement("textarea");
		this.sink.className = "mac-sink";
		this.sink.setAttribute("aria-label", `Keyboard of ${w.title}`);
		this.el.append(bar, this.canvas, this.sink);
		this.#input();
		const a = wm$.get().area;
		const ah = (a.h || innerHeight - 64) - 2 * SIM_MARGIN - SIM_TITLE_H - SIM_BAR_H;
		const k = Math.min(1, ah / w.height, ((a.w || innerWidth) - 2 * SIM_MARGIN) / w.width);
		const ww = Math.max(200, Math.round(w.width * k)), hh = Math.round(w.height * k) + SIM_TITLE_H + SIM_BAR_H;
		wm.open({
			id: this.id, appId: SIM.id, meta: SIM, title: `${w.title} (${m.node})`, content: this.el, dockId: `dock-${this.id}`,
			x: Math.max(0, Math.round(((a.w || innerWidth) - ww) / 2)), y: Math.max(0, Math.round(((a.h || innerHeight) - hh) / 2)), w: ww, h: hh, minW: 160, minH: 200,
			onClose: () => { m.s.simClose(this.udid); this.remove(); return false; },
			onFocus: () => requestAnimationFrame(() => this.sink.focus({ preventScroll: true })),
		});
	}

	update(w: { stream: number; width: number; height: number; title: string }): void {
		this.stream = w.stream;
		this.width = w.width;
		this.height = w.height;
		wm.update(this.id, { title: `${w.title} (${this.m.node})` });
	}

	draw(f: VideoFrame): void {
		if (this.canvas.width !== f.displayWidth || this.canvas.height !== f.displayHeight) {
			this.canvas.width = f.displayWidth;
			this.canvas.height = f.displayHeight;
		}
		this.ctx.drawImage(f, 0, 0);
		this.frames++;
	}

	#send(cmd: Record<string, unknown>): void {
		this.sent.push(cmd);
		if (this.sent.length > 50) this.sent.shift();
		this.m.s.simInput(this.udid, cmd);
	}

	/** A pointer in the device's points (the picture letterboxed in the canvas). */
	#at(e: { clientX: number; clientY: number }): [number, number] {
		const r = this.canvas.getBoundingClientRect(), k = Math.min(r.width / this.width, r.height / this.height) || 1;
		const x = (e.clientX - r.left - (r.width - this.width * k) / 2) / k, y = (e.clientY - r.top - (r.height - this.height * k) / 2) / k;
		return [Math.max(0, Math.min(this.width, x)), Math.max(0, Math.min(this.height, y))];
	}

	#input(): void {
		const c = this.canvas, size = () => ({ width: this.width, height: this.height });
		const touch = (phase: "down" | "move" | "up") => {
			const pts = [...this.#touches.values()];
			if (pts.length >= 2 || (this.#two && phase === "up")) {
				const [a, b] = pts.length >= 2 ? pts : [pts[0] ?? [0, 0], pts[0] ?? [0, 0]];
				this.#send({ type: `touch2-${phase}`, x1: a![0], y1: a![1], x2: b![0], y2: b![1], ...size() });
			} else if (pts[0]) this.#send({ type: `touch1-${phase}`, x: pts[0][0], y: pts[0][1], ...size() });
		};
		c.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			c.setPointerCapture(e.pointerId);
			this.sink.focus({ preventScroll: true });
			if (e.button !== 0) return;
			const was = this.#touches.size;
			this.#touches.set(e.pointerId, this.#at(e));
			if (was === 1) {
				// A second finger: the first one's touch ends, a two-finger touch begins.
				const [p] = [...this.#touches.values()];
				this.#send({ type: "touch1-up", x: p![0], y: p![1], ...size() });
				this.#two = true;
			}
			if (this.#touches.size <= 2) touch("down");
		});
		c.addEventListener("pointermove", (e) => {
			if (!this.#touches.has(e.pointerId)) return;
			this.#touches.set(e.pointerId, this.#at(e));
			touch("move");
		});
		const up = (e: PointerEvent) => {
			if (!this.#touches.has(e.pointerId)) return;
			this.#touches.set(e.pointerId, this.#at(e));
			touch("up");
			this.#touches.delete(e.pointerId);
			if (!this.#touches.size) this.#two = false;
		};
		c.addEventListener("pointerup", up);
		c.addEventListener("pointercancel", up);
		c.addEventListener("contextmenu", (e) => e.preventDefault());
		c.addEventListener("wheel", (e) => {
			e.preventDefault();
			const [x, y] = this.#at(e);
			if (!e.ctrlKey) return this.#send({ type: "scroll", deltaX: e.deltaX, deltaY: e.deltaY });
			// Ctrl+wheel (a trackpad's pinch): two fingers about the pointer, apart as the pinch says.
			const p = this.#pinch;
			const pts = (s: number, cx: number, cy: number) => ({ x1: cx - s / 2, y1: cy, x2: cx + s / 2, y2: cy, ...size() });
			if (!p) {
				this.#pinch = { spread: 100, x, y, t: undefined };
				this.#send({ type: "touch2-down", ...pts(100, x, y) });
			}
			const q = this.#pinch!;
			q.spread = Math.max(20, Math.min(Math.min(this.width, this.height), q.spread - e.deltaY * 2));
			this.#send({ type: "touch2-move", ...pts(q.spread, q.x, q.y) });
			clearTimeout(q.t);
			q.t = setTimeout(() => {
				this.#send({ type: "touch2-up", ...pts(q.spread, q.x, q.y) });
				this.#pinch = null;
			}, QUIET_MS);
		}, { passive: false });
		const s = this.sink;
		let composing = false;
		s.addEventListener("compositionstart", () => { composing = true; });
		s.addEventListener("compositionend", (e) => { composing = false; if (e.data) this.#send({ type: "type", text: e.data }); s.value = ""; });
		s.addEventListener("keydown", (e) => {
			if (composing || e.isComposing || e.keyCode === 229 || MODIFIER_CODES.has(e.code) || !hidUsage(e.code)) return;
			e.preventDefault();
			e.stopPropagation();
			const modifiers = [e.shiftKey && "shift", e.ctrlKey && "control", e.altKey && "option", e.metaKey && "command"].filter(Boolean);
			this.#send({ type: "key", code: e.code, ...(modifiers.length ? { modifiers } : {}) });
		});
	}

	remove(): void {
		this.m.sims.delete(this.udid);
		if (wm.get(this.id)) wm.remove(this.id);
	}
}

/** KW.mac, for tests: the sessions' state, and the actions Settings has. */
export const macApi = {
	nodes: () => macNodes$.get(),
	state: () => [...nodes.values()].map((n) => n.session?.state() ?? { node: n.d.node, off: true }),
	sims: () => [...nodes.values()].flatMap((n) => [...(n.session?.sims.values() ?? [])].map((s) => ({ udid: s.udid, id: s.id, frames: s.frames, sent: s.sent }))),
	clipboard: () => [...hostClipboardLog],
	enable: setMacApps,
	show: showMacApps,
	launch: (node: string, app: string) => nodes.get(node)?.session?.launch(app),
};
