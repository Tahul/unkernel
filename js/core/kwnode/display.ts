// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A session with a macOS node's kwdisplay (node/DISPLAY.md): its apps (and
// simulators, in Simulator) on a virtual display of the Mac, streamed as video, on a
// DISPLAY stream (OPEN kind 8, OFFER bit 12). openDisplay() writes HELLO,
// parses kwdisplay's records into the session's callbacks and promises,
// and has a method per record of the tab's. The record codec
// (encodeRecord(), decodeRecord(), encodeInput()) is pure, for tests.
//
// WebTransport (DISPLAY.md, WebTransport): where globalThis.WebTransport
// exists and WELCOME offers it, the session opens it at the node's host,
// presents the token on a bidirectional stream, and from then on takes
// VIDEO_FRAME and TILE from unidirectional streams (one record each) and
// AUDIO from datagrams, and sends INPUT of moves alone as datagrams and
// every other INPUT on the bidirectional stream. Frames are delivered in
// `captured` order per stream: one older than a frame delivered is dropped,
// the deltas after it too until a key frame, which KEYFRAME asks for. A
// connection that fails leaves everything on the DISPLAY stream, silently.
//
// On the thread that holds the node (createKernel's, the page's in worker
// mode too). The session ends with its DISPLAY stream (close(), kwdisplay
// or the node going); the Mac keeps its apps for WELCOME's `grace`, so a
// HELLO with the same `session` resumes them.

import type { KwNode, KwNodeStream } from "../kwnode.ts";
import { wallNow } from "./app.ts";
import { ByteQueue } from "./bytes.ts";

export const DISPLAY_VERSION = 1;

/** Record types, tab to kwdisplay (DISPLAY.md). */
export const D = {
	hello: 0x01, ping: 0x02, launch: 0x03, appsGet: 0x04, windowOp: 0x05, input: 0x06, clipboard: 0x07, quitApp: 0x08,
	keyframe: 0x09, displaySet: 0x0a, simsGet: 0x0b, simOpen: 0x0c, drop: 0x0f, audioIn: 0x10, cameraIn: 0x11,
	// kwdisplay to tab
	welcome: 0x40, pong: 0x41, videoConfig: 0x42, videoFrame: 0x43, tile: 0x44, windows: 0x45, apps: 0x46, launched: 0x47,
	appExit: 0x48, cursor: 0x49, clipboardOut: 0x4a, audio: 0x4b, sims: 0x4c, error: 0x4e, shape: 0x4f,
} as const;

/** WINDOW_OP's ops. */
export const WINDOW_OP = { raise: 1, close: 2, minimize: 3, moveResize: 4, zoom: 5, unminimize: 6 } as const;
export type WindowOp = keyof typeof WINDOW_OP;

/** INPUT's modifier bits. */
export const MOD = { shift: 1, control: 2, option: 4, command: 8, capsLock: 16, fn: 32 } as const;

/** Scroll and gesture phases. */
export const PHASE = { none: 0, began: 1, changed: 2, ended: 3, momentum: 4, momentumEnded: 5 } as const;

export interface DisplayOptions {
	/** The session's id, kept by the caller (a reload resumes it); default a new one. */
	session?: string;
	/** Points. */
	width: number;
	height: number;
	/** 1 or 2; default 2. */
	scale?: number;
	/** Default 60. */
	fps?: number;
	/** Codecs this side decodes, preferred first; default ["hevc", "h264"]. */
	codecs?: string[];
	/** TILEs make a still screen exact; default true. */
	lossless?: boolean;
	/** AUDIO records; default true. */
	audio?: boolean;
	/** Where the Mac cascades this session's new windows from (points; DISPLAY.md HELLO), so several Macs' do not land on each other. */
	cascade?: [number, number];
	/** Use WebTransport where it can (default true). */
	webtransport?: boolean;
	/** The node's host, as this side reached kwnode (WebTransport goes there); without it, no WebTransport. */
	host?: string;
	/** @internal A WebTransport class (tests); default globalThis.WebTransport. */
	WebTransport?: WebTransportClass;
}

export interface DisplayWelcome {
	version: number;
	session: string;
	resumed: boolean;
	grace: number;
	display: { id: number; width: number; height: number; scale: number; fps: number };
	features: string[];
	webtransport?: { port: number; path: string; token: string; certificateHashes: string[] };
}

export type DisplayWindowKind = "normal" | "panel" | "sheet" | "menu" | "popover" | "tooltip" | "menubar" | "modal";

/** A window of the display (WINDOWS), in points. */
export interface DisplayWindow {
	id: number;
	pid: number;
	app: string;
	bundle: string;
	title: string;
	x: number;
	y: number;
	w: number;
	h: number;
	kind: DisplayWindowKind;
	parent?: number;
	focused: boolean;
	minimized: boolean;
	/** Its outline once measured (DISPLAY.md, Window outlines): corners' radius in points, or its SHAPE's serial. */
	radius?: number;
	shape?: number;
}

/** A window's outline as an alpha mask (SHAPE): PNG, the window's size in pixels. */
export interface DisplayShape {
	window: number;
	serial: number;
	png: Uint8Array;
}

export interface DisplayVideoConfig {
	stream: number;
	codec: string;
	codedWidth: number;
	codedHeight: number;
	description: Uint8Array;
}

export interface DisplayRect { x: number; y: number; w: number; h: number }

export interface DisplayVideoFrame {
	stream: number;
	key: boolean;
	/** The Mac's wall clock, ms. */
	captured: number;
	/** The rectangles that changed, pixels; empty: all. */
	dirty: DisplayRect[];
	/** One access unit, length-prefixed NAL units. */
	data: Uint8Array;
}

export interface DisplayTile extends DisplayRect {
	stream: number;
	/** 1: PNG. */
	format: number;
	data: Uint8Array;
}

export type DisplayCursor = { shown: false } | { shown: true; hotX: number; hotY: number; scale: number; png: Uint8Array };

export interface DisplayClipboard { items: { type: string; data: string }[] }

export interface DisplayAudio {
	stream: number;
	captured: number;
	/** One Opus packet, 48 kHz stereo, 10 ms. */
	data: Uint8Array;
}

export interface DisplayApp {
	name: string;
	bundle: string;
	path: string;
	/** A 64x64-point PNG at 2x, base64. */
	icon: string;
	running: boolean;
}

export interface DisplaySim {
	udid: string;
	name: string;
	runtime: string;
	family: string;
	state: string;
}


export type DisplayLaunched = { id: string; pid: number; bundle: string } | { id: string; error: string };

/** INPUT's events (DISPLAY.md, Input); points are the display's. */
export type DisplayInput =
	| { type: "move"; x: number; y: number; buttons: number }
	| { type: "button"; button: number; down: boolean; clicks: number; x: number; y: number }
	| { type: "scroll"; dx: number; dy: number; phase: number; x: number; y: number }
	| { type: "key"; usage: number; down: boolean; modifiers: number }
	| { type: "text"; text: string }
	| { type: "gesture"; gesture: number; phase: number; amount: number; x: number; y: number }
	| { type: "modifiers"; modifiers: number };

/** A kwdisplay record, decoded (decodeRecord()). */
export type DisplayRecord =
	| { type: "welcome"; welcome: DisplayWelcome }
	| { type: "pong"; sent: number; now: number }
	| { type: "videoConfig"; config: DisplayVideoConfig }
	| { type: "videoFrame"; frame: DisplayVideoFrame }
	| { type: "tile"; tile: DisplayTile }
	| { type: "windows"; windows: DisplayWindow[] }
	| { type: "apps"; apps: DisplayApp[] }
	| { type: "launched"; launched: DisplayLaunched }
	| { type: "appExit"; pid: number; bundle: string }
	| { type: "cursor"; cursor: DisplayCursor }
	| { type: "clipboard"; clipboard: DisplayClipboard }
	| { type: "audio"; audio: DisplayAudio }
	| { type: "sims"; sims: DisplaySim[] }
	| { type: "shape"; shape: DisplayShape }
	| { type: "error"; message: string }
	| { type: "unknown"; code: number };

const enc = new TextEncoder(), dec = new TextDecoder();
const b64bytes = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** A record: `u32 length` (type and payload), `u8 type`, the payload. */
export function encodeRecord(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array<ArrayBuffer> {
	const r = new Uint8Array(5 + payload.length);
	new DataView(r.buffer).setUint32(0, payload.length + 1, true);
	r[4] = type;
	r.set(payload, 5);
	return r;
}

const json = (type: number, v: unknown) => encodeRecord(type, enc.encode(JSON.stringify(v)));

/** INPUT's payload: the events, each `u8 kind` and its fields. */
export function encodeInput(events: readonly DisplayInput[]): Uint8Array<ArrayBuffer> {
	const texts = events.map((e) => (e.type === "text" ? enc.encode(e.text).subarray(0, 0xffff) : null));
	let n = 0;
	for (const [i, e] of events.entries()) n += { move: 10, button: 12, scroll: 18, key: 6, text: 3 + (texts[i]?.length ?? 0), gesture: 15, modifiers: 3 }[e.type];
	const b = new Uint8Array(n), v = new DataView(b.buffer);
	let o = 0;
	const u8 = (x: number) => void v.setUint8(o++, x);
	const u16 = (x: number) => { v.setUint16(o, x, true); o += 2; };
	const f32 = (x: number) => { v.setFloat32(o, x, true); o += 4; };
	for (const [i, e] of events.entries()) {
		switch (e.type) {
			case "move": u8(1); f32(e.x); f32(e.y); u8(e.buttons); break;
			case "button": u8(2); u8(e.button); u8(e.down ? 1 : 0); u8(e.clicks); f32(e.x); f32(e.y); break;
			case "scroll": u8(3); f32(e.dx); f32(e.dy); u8(e.phase); f32(e.x); f32(e.y); break;
			case "key": u8(4); u16(e.usage); u8(e.down ? 1 : 0); u16(e.modifiers); break;
			case "text": { const t = texts[i]!; u8(5); u16(t.length); b.set(t, o); o += t.length; break; }
			case "gesture": u8(6); u8(e.gesture); u8(e.phase); f32(e.amount); f32(e.x); f32(e.y); break;
			case "modifiers": u8(7); u16(e.modifiers); break;
		}
	}
	return b;
}

/** INPUT's payload back as events (kwdisplay's side; tests). Stops at an unknown kind. */
export function decodeInput(p: Uint8Array): DisplayInput[] {
	const v = new DataView(p.buffer, p.byteOffset, p.byteLength), out: DisplayInput[] = [];
	let o = 0;
	const u8 = () => v.getUint8(o++);
	const u16 = () => { o += 2; return v.getUint16(o - 2, true); };
	const f32 = () => { o += 4; return v.getFloat32(o - 4, true); };
	while (o < p.length) {
		const k = u8();
		if (k === 1) out.push({ type: "move", x: f32(), y: f32(), buttons: u8() });
		else if (k === 2) out.push({ type: "button", button: u8(), down: !!u8(), clicks: u8(), x: f32(), y: f32() });
		else if (k === 3) out.push({ type: "scroll", dx: f32(), dy: f32(), phase: u8(), x: f32(), y: f32() });
		else if (k === 4) out.push({ type: "key", usage: u16(), down: !!u8(), modifiers: u16() });
		else if (k === 5) { const n = u16(); out.push({ type: "text", text: dec.decode(p.subarray(o, o + n)) }); o += n; }
		else if (k === 6) out.push({ type: "gesture", gesture: u8(), phase: u8(), amount: f32(), x: f32(), y: f32() });
		else if (k === 7) out.push({ type: "modifiers", modifiers: u16() });
		else break;
	}
	return out;
}

/** A kwdisplay record's payload, decoded by its type. Payloads are views, not copies. */
export function decodeRecord(type: number, p: Uint8Array): DisplayRecord {
	const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
	const j = <T>() => JSON.parse(dec.decode(p)) as T;
	switch (type) {
		case D.welcome: return { type: "welcome", welcome: j<DisplayWelcome>() };
		case D.pong: return { type: "pong", sent: v.getFloat64(0, true), now: v.getFloat64(8, true) };
		case D.videoConfig: {
			const c = j<Omit<DisplayVideoConfig, "description"> & { description?: string }>();
			return { type: "videoConfig", config: { ...c, description: b64bytes(c.description ?? "") } };
		}
		case D.videoFrame: {
			const n = v.getUint16(13, true), dirty: DisplayRect[] = [];
			for (let i = 0, o = 15; i < n; i++, o += 8) dirty.push({ x: v.getUint16(o, true), y: v.getUint16(o + 2, true), w: v.getUint16(o + 4, true), h: v.getUint16(o + 6, true) });
			return { type: "videoFrame", frame: { stream: v.getUint32(0, true), key: (p[4]! & 1) !== 0, captured: v.getFloat64(5, true), dirty, data: p.subarray(15 + 8 * n) } };
		}
		case D.tile:
			return { type: "tile", tile: { stream: v.getUint32(0, true), x: v.getUint16(4, true), y: v.getUint16(6, true), w: v.getUint16(8, true), h: v.getUint16(10, true), format: p[12]!, data: p.subarray(13) } };
		case D.windows: return { type: "windows", windows: j<DisplayWindow[]>() };
		case D.apps: return { type: "apps", apps: j<DisplayApp[]>() };
		case D.launched: return { type: "launched", launched: j<DisplayLaunched>() };
		case D.appExit: { const x = j<{ pid: number; bundle: string }>(); return { type: "appExit", pid: x.pid, bundle: x.bundle }; }
		case D.cursor:
			return { type: "cursor", cursor: p[0] ? { shown: true, hotX: v.getUint16(1, true), hotY: v.getUint16(3, true), scale: p[5]!, png: p.subarray(6) } : { shown: false } };
		case D.clipboardOut: return { type: "clipboard", clipboard: j<DisplayClipboard>() };
		case D.audio: return { type: "audio", audio: { stream: v.getUint32(0, true), captured: v.getFloat64(4, true), data: p.subarray(12) } };
		case D.sims: return { type: "sims", sims: j<DisplaySim[]>() };
		case D.shape: return { type: "shape", shape: { window: v.getUint32(0, true), serial: v.getUint32(4, true), png: p.subarray(8) } };
		case D.error: return { type: "error", message: j<{ message: string }>().message };
		default: return { type: "unknown", code: type };
	}
}

/** The parts of WebTransport the session uses. */
export interface WebTransportLike {
	readonly ready: Promise<unknown>;
	readonly closed: Promise<unknown>;
	readonly datagrams: { readonly readable: ReadableStream<Uint8Array>; readonly writable: WritableStream<Uint8Array> };
	readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
	createBidirectionalStream(): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
	close(): void;
}
export type WebTransportClass = new (url: string, opts: { serverCertificateHashes: { algorithm: string; value: BufferSource }[] }) => WebTransportLike;

/** A certificate hash as WELCOME gives it: hex (64 digits) or base64. */
function hashBytes(s: string): Uint8Array<ArrayBuffer> {
	if (/^[0-9a-f]{64}$/i.test(s)) return Uint8Array.from(s.match(/../g)!, (h) => Number.parseInt(h, 16));
	return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

/**
 * A session (see the top). Set the callbacks at once (records follow);
 * each is called for every record of its kind, also those a promise
 * method (apps(), launch(), ...) waits for.
 */
export interface DisplaySession {
	readonly id: string;
	/** WELCOME, the first (and after setDisplay(), the latest: `welcome` is updated). */
	readonly ready: Promise<DisplayWelcome>;
	welcome: DisplayWelcome | null;
	/** The latest WINDOWS. */
	readonly windows: DisplayWindow[];
	/** Where VIDEO_FRAME, TILE and AUDIO come from now. */
	readonly transport: "stream" | "webtransport";
	/** The best round trip so far (ms) and the Mac's wall clock minus this side's (wallNow()), from pings. */
	readonly clock: { rtt: number; offset: number; samples: number };

	onWelcome?: (w: DisplayWelcome) => void;
	onWindows?: (w: DisplayWindow[]) => void;
	onVideoConfig?: (c: DisplayVideoConfig) => void;
	onVideoFrame?: (f: DisplayVideoFrame) => void;
	onTile?: (t: DisplayTile) => void;
	onCursor?: (c: DisplayCursor) => void;
	onClipboard?: (c: DisplayClipboard) => void;
	onAudio?: (a: DisplayAudio) => void;
	onApps?: (a: DisplayApp[]) => void;
	onLaunched?: (l: DisplayLaunched) => void;
	onAppExit?: (e: { pid: number; bundle: string }) => void;
	onSims?: (s: DisplaySim[]) => void;
	/** A window's outline mask (WINDOWS names its serial). */
	onShape?: (s: DisplayShape) => void;
	onError?: (message: string) => void;
	/** The transport changed (WebTransport up, or gone). */
	onTransport?: (t: "stream" | "webtransport") => void;

	/** LAUNCH; resolves at its LAUNCHED (rejects with its error). */
	launch(app: string, o?: { args?: string[]; urls?: string[]; join?: boolean }): Promise<{ pid: number; bundle: string }>;
	/** APPS_GET; resolves at the next APPS. */
	apps(): Promise<DisplayApp[]>;
	/** Resolves at app `pid`'s APP_EXIT (rejects when the session ends first). */
	exited(pid: number): Promise<void>;
	windowOp(window: number, op: WindowOp, rect?: DisplayRect): void;
	input(events: readonly DisplayInput[]): void;
	clipboard(c: DisplayClipboard): void;
	quitApp(pid: number): void;
	keyframe(stream: number): void;
	setDisplay(d: { width?: number; height?: number; scale?: number; fps?: number; bitrate?: number }): void;
	/** SIMS_GET; resolves at the next SIMS. */
	sims(): Promise<DisplaySim[]>;
	/** SIM_OPEN: the device booted and shown in Simulator, a window like any app's; resolves at its LAUNCHED (Simulator's). */
	simOpen(udid: string): Promise<{ pid: number; bundle: string }>;
	drop(x: number, y: number, paths: string[]): void;
	audioIn(captured: number, packet: Uint8Array): void;
	cameraIn(key: boolean, captured: number, accessUnit: Uint8Array): void;
	ping(): void;
	/** Ends the session's stream (the Mac keeps its apps for the grace). */
	close(): void;
	/** The stream's end: how it ended. */
	readonly closed: Promise<{ error?: string }>;
}

/** Opens a DISPLAY stream on `node` (it offers display, and has a lease) and says HELLO. */
export async function openDisplay(node: KwNode, opts: DisplayOptions): Promise<DisplaySession> {
	const stream = await node.openStream("display");
	return startDisplay(stream, opts);
}

/**
 * A Mac's apps and simulators without a session (DISPLAY.md, The session:
 * APPS_GET and SIMS_GET before HELLO make no display): for menus. The
 * stream closes after both answers.
 */
export async function displayLists(node: KwNode): Promise<{ apps: DisplayApp[]; sims: DisplaySim[] }> {
	const stream = await node.openStream("display");
	const w = stream.writable.getWriter();
	try {
		await w.write(encodeRecord(D.appsGet));
		await w.write(encodeRecord(D.simsGet));
		const q = new ByteQueue();
		let apps: DisplayApp[] | undefined, sims: DisplaySim[] | undefined;
		for await (const chunk of stream.readable as unknown as AsyncIterable<Uint8Array>) {
			q.push(chunk);
			for (let r = q.record(false); r; r = q.record(false)) {
				const x = decodeRecord(r.type, r.payload);
				if (x.type === "apps") apps = x.apps;
				else if (x.type === "sims") sims = x.sims;
				else if (x.type === "error") throw new Error(x.message);
			}
			if (apps && sims) return { apps, sims };
		}
		throw new Error("the display stream ended before its lists");
	} finally {
		stream.close();
	}
}

/** @internal The session on a stream (openDisplay(); tests give their own). */
export function startDisplay(stream: KwNodeStream, opts: DisplayOptions): DisplaySession {
	const id = opts.session ?? globalThis.crypto.randomUUID();
	const w = stream.writable.getWriter();
	let ended = false;
	const send = (r: Uint8Array) => {
		if (!ended) void w.write(r).catch(() => {});
	};
	let launchSeq = 0;
	const launches = new Map<string, { resolve: (v: { pid: number; bundle: string }) => void; reject: (e: Error) => void }>();
	const appsWait: ((a: DisplayApp[]) => void)[] = [];
	const simsWait: ((s: DisplaySim[]) => void)[] = [];
	const exits = new Map<number, { resolve: () => void; reject: (e: Error) => void }[]>();
	let resolveReady!: (w: DisplayWelcome) => void, rejectReady!: (e: Error) => void;
	const ready = new Promise<DisplayWelcome>((res, rej) => { resolveReady = res; rejectReady = rej; });
	ready.catch(() => {});
	let wt = null as WebTransportLike | null;
	let wtWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
	let dgWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
	/** Per stream: the latest frame delivered (captured), and whether deltas wait for a key frame. */
	const order = new Map<number, { last: number; needKey: boolean }>();

	const s: DisplaySession = {
		id, ready, welcome: null, windows: [], transport: "stream", clock: { rtt: Infinity, offset: 0, samples: 0 },
		launch(app, o = {}) {
			const lid = `l${++launchSeq}`;
			return new Promise((resolve, reject) => {
				if (ended) return reject(new Error("the display session ended"));
				launches.set(lid, { resolve, reject });
				send(json(D.launch, { id: lid, app, ...(o.args?.length ? { args: o.args } : {}), ...(o.urls?.length ? { urls: o.urls } : {}), ...(o.join ? { join: true } : {}) }));
			});
		},
		apps() {
			return new Promise((resolve, reject) => {
				if (ended) return reject(new Error("the display session ended"));
				appsWait.push(resolve);
				send(encodeRecord(D.appsGet));
			});
		},
		exited(pid) {
			return new Promise((resolve, reject) => {
				if (ended) return reject(new Error("the display session ended"));
				exits.set(pid, [...(exits.get(pid) ?? []), { resolve, reject }]);
			});
		},
		windowOp(window, op, rect) {
			const b = new Uint8Array(rect ? 21 : 5), v = new DataView(b.buffer);
			v.setUint32(0, window, true);
			b[4] = WINDOW_OP[op];
			if (rect) [rect.x, rect.y, rect.w, rect.h].forEach((x, i) => v.setFloat32(5 + 4 * i, x, true));
			send(encodeRecord(D.windowOp, b));
		},
		input(events) {
			if (!events.length) return;
			const r = encodeRecord(D.input, encodeInput(events));
			if (dgWriter && events.every((e) => e.type === "move")) void dgWriter.write(r).catch(() => {});
			else if (wtWriter) void wtWriter.write(r).catch(() => send(r));
			else send(r);
		},
		clipboard: (c) => send(json(D.clipboard, c)),
		quitApp: (pid) => send(encodeRecord(D.quitApp, u32(pid))),
		keyframe: (n) => send(encodeRecord(D.keyframe, u32(n))),
		setDisplay: (d) => send(json(D.displaySet, d)),
		sims() {
			return new Promise((resolve, reject) => {
				if (ended) return reject(new Error("the display session ended"));
				simsWait.push(resolve);
				send(encodeRecord(D.simsGet));
			});
		},
		simOpen(udid) {
			const lid = `l${++launchSeq}`;
			return new Promise((resolve, reject) => {
				if (ended) return reject(new Error("the display session ended"));
				launches.set(lid, { resolve, reject });
				send(json(D.simOpen, { id: lid, udid }));
			});
		},
		drop: (x, y, paths) => send(json(D.drop, { x, y, paths })),
		audioIn(captured, packet) {
			const b = new Uint8Array(8 + packet.length);
			new DataView(b.buffer).setFloat64(0, captured, true);
			b.set(packet, 8);
			send(encodeRecord(D.audioIn, b));
		},
		cameraIn(key, captured, au) {
			const b = new Uint8Array(9 + au.length);
			b[0] = key ? 1 : 0;
			new DataView(b.buffer).setFloat64(1, captured, true);
			b.set(au, 9);
			send(encodeRecord(D.cameraIn, b));
		},
		ping() {
			const b = new Uint8Array(8);
			new DataView(b.buffer).setFloat64(0, wallNow(), true);
			send(encodeRecord(D.ping, b));
		},
		close() {
			stream.close();
		},
		closed: undefined as unknown as DisplaySession["closed"],
	};

	const setTransport = (t: "stream" | "webtransport") => {
		if (s.transport === t) return;
		(s as { transport: string }).transport = t;
		s.onTransport?.(t);
	};

	/** A frame in `captured` order (see the top), or dropped. */
	const frame = (f: DisplayVideoFrame) => {
		let o = order.get(f.stream);
		if (!o) order.set(f.stream, (o = { last: -Infinity, needKey: false }));
		if (f.captured < o.last) {
			if (!o.needKey) s.keyframe(f.stream);
			o.needKey = true;
			return;
		}
		if (o.needKey && !f.key) return;
		o.needKey = false;
		o.last = f.captured;
		s.onVideoFrame?.(f);
	};

	const dispatch = (type: number, p: Uint8Array) => {
		let r: DisplayRecord;
		try {
			r = decodeRecord(type, p);
		} catch {
			return; // a record this side cannot read is ignored, as an unknown one
		}
		switch (r.type) {
			case "welcome":
				s.welcome = r.welcome;
				resolveReady(r.welcome);
				s.onWelcome?.(r.welcome);
				if (!wt) void upgrade(r.welcome);
				break;
			case "pong": {
				const now = wallNow(), rtt = now - r.sent;
				s.clock.samples++;
				if (rtt <= s.clock.rtt) {
					s.clock.rtt = rtt;
					s.clock.offset = r.now - (r.sent + now) / 2;
				}
				break;
			}
			case "videoConfig":
				// A new configuration starts the stream over: the next frame is a key frame.
				order.delete(r.config.stream);
				s.onVideoConfig?.(r.config);
				break;
			case "videoFrame": frame(r.frame); break;
			case "tile": s.onTile?.(r.tile); break;
			case "windows": (s as { windows: DisplayWindow[] }).windows = r.windows; s.onWindows?.(r.windows); break;
			case "apps": s.onApps?.(r.apps); for (const f of appsWait.splice(0)) f(r.apps); break;
			case "launched": {
				const l = launches.get(r.launched.id);
				launches.delete(r.launched.id);
				if (l) "error" in r.launched ? l.reject(new Error(r.launched.error)) : l.resolve({ pid: r.launched.pid, bundle: r.launched.bundle });
				s.onLaunched?.(r.launched);
				break;
			}
			case "appExit":
				for (const x of exits.get(r.pid) ?? []) x.resolve();
				exits.delete(r.pid);
				s.onAppExit?.({ pid: r.pid, bundle: r.bundle });
				break;
			case "cursor": s.onCursor?.(r.cursor); break;
			case "clipboard": s.onClipboard?.(r.clipboard); break;
			case "audio": s.onAudio?.(r.audio); break;
			case "sims": s.onSims?.(r.sims); for (const f of simsWait.splice(0)) f(r.sims); break;
			case "shape": s.onShape?.(r.shape); break;
			case "error": s.onError?.(r.message); break;
		}
	};

	/** WebTransport, where it can (see the top); a failure leaves the DISPLAY stream as it is. */
	const upgrade = async (welcome: DisplayWelcome) => {
		const offer = welcome.webtransport;
		const WT = opts.WebTransport ?? (globalThis as { WebTransport?: WebTransportClass }).WebTransport;
		if (!offer || !WT || !opts.host || opts.webtransport === false || ended) return;
		let t: WebTransportLike;
		try {
			const host = opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
			t = new WT(`https://${host}:${offer.port}/${offer.path.replace(/^\//, "")}`, {
				serverCertificateHashes: (offer.certificateHashes ?? []).map((h) => ({ algorithm: "sha-256", value: hashBytes(h) })),
			});
			wt = t;
			await t.ready;
			const bidi = await t.createBidirectionalStream();
			const bw = bidi.writable.getWriter();
			const token = enc.encode(offer.token);
			const head = new Uint8Array(2 + token.length);
			new DataView(head.buffer).setUint16(0, token.length, true);
			head.set(token, 2);
			await bw.write(head);
			if (ended) return t.close();
			wtWriter = bw;
			dgWriter = t.datagrams.writable.getWriter();
			setTransport("webtransport");
		} catch {
			try { wt?.close(); } catch {}
			wt = null;
			return;
		}
		const down = () => {
			wtWriter = dgWriter = null;
			if (wt === t) wt = null;
			setTransport("stream");
		};
		void t.closed.then(down, down);
		// Datagrams: one record each (AUDIO).
		void (async () => {
			for await (const d of t.datagrams.readable as unknown as AsyncIterable<Uint8Array>) record(d);
		})().catch(() => {});
		// Unidirectional streams: one record each (VIDEO_FRAME, TILE).
		void (async () => {
			for await (const u of t.incomingUnidirectionalStreams as unknown as AsyncIterable<ReadableStream<Uint8Array>>) {
				void new Response(u).arrayBuffer().then((b) => record(new Uint8Array(b)), () => {});
			}
		})().catch(() => {});
	};
	/** One whole record (a datagram's, a unidirectional stream's). */
	const record = (b: Uint8Array) => {
		if (b.length < 5 || ended) return;
		const n = new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
		if (n < 1 || 4 + n > b.length) return;
		dispatch(b[4]!, b.subarray(5, 4 + n));
	};

	(s as { closed: DisplaySession["closed"] }).closed = (async () => {
		const q = new ByteQueue();
		let error: string | undefined;
		try {
			for await (const chunk of stream.readable as unknown as AsyncIterable<Uint8Array>) {
				q.push(chunk);
				for (let r = q.record(false); r; r = q.record(false)) dispatch(r.type, r.payload);
			}
		} catch (e) {
			error = (e as Error).message;
		}
		ended = true;
		try { wt?.close(); } catch {}
		const gone = new Error(error ? `the display session ended: ${error}` : "the display session ended");
		rejectReady(gone);
		for (const l of launches.values()) l.reject(gone);
		for (const l of exits.values()) for (const x of l) x.reject(gone);
		exits.clear();
		launches.clear();
		appsWait.length = simsWait.length = 0;
		stream.close();
		return error ? { error } : {};
	})();

	send(json(D.hello, {
		version: DISPLAY_VERSION, session: id, width: Math.round(opts.width), height: Math.round(opts.height), scale: opts.scale ?? 2, fps: opts.fps ?? 60,
		codecs: opts.codecs ?? ["hevc", "h264"], lossless: opts.lossless ?? true, audio: opts.audio ?? true,
		webtransport: opts.webtransport !== false && !!opts.host && !!(opts.WebTransport ?? (globalThis as { WebTransport?: unknown }).WebTransport),
		...(opts.cascade ? { cascade: opts.cascade } : {}),
	}));
	return s;
}

function u32(n: number): Uint8Array {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, n >>> 0, true);
	return b;
}

/**
 * A macOS node that shows apps (createKernel's `onNodeDisplay`): open() a
 * session on it (closing the one open), and `session`, the one open. The
 * guest's `kwmac` uses that session; with none, it calls onWant() (the
 * embedder opens one, or rejects with why not).
 */
export interface NodeDisplay {
	/** The node's name. */
	readonly node: string;
	/** The node's host, as this side reached it. */
	readonly host: string;
	readonly session: DisplaySession | null;
	open(opts: Omit<DisplayOptions, "host" | "WebTransport">): Promise<DisplaySession>;
	/** Set by the embedder: the guest wants a session and none is open. */
	onWant?: () => Promise<DisplaySession>;
}

/** createKernel's `onNodeDisplay`: called once per node that offers display, on the thread createKernel ran on. */
export type NodeDisplayOpener = (display: NodeDisplay) => void;

/** @internal A node's NodeDisplay (nodes.ts). */
export function nodeDisplay(node: KwNode, url: string): NodeDisplay {
	let host = "";
	try {
		host = new URL(url).hostname.replace(/^\[|\]$/g, "");
	} catch {}
	let current = null as DisplaySession | null;
	const d: NodeDisplay = {
		node: node.offer.name,
		host,
		get session() {
			return current;
		},
		async open(opts) {
			current?.close();
			const s = await openDisplay(node, { ...opts, host });
			current = s;
			void s.closed.then(() => { if (current === s) current = null; });
			return s;
		},
	};
	return d;
}

/** The session open on `d`, or the one its embedder opens for the guest (onWant()). */
export async function wantDisplay(d: NodeDisplay): Promise<DisplaySession> {
	if (d.session) return d.session;
	if (!d.onWant) throw new Error(`nothing here shows kwnode ${d.node}'s apps (the page's desktop does; createKernel's onNodeDisplay)`);
	return d.onWant();
}
