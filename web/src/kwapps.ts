// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Native GPU apps as windows of the page's desktop: the guest's `kwapp CMD`
// runs CMD on a resource machine's GPU (node/README.md, Native GPU apps), and
// the SDK hands its session here (createKernel's onApp, boot.ts; on this
// thread in worker mode too: the nodes' connections are this thread's).
// - the window (wm.ts; id kwapp-N, kind "kwapp") opens at the stream's first
//   CONFIG, at its size scaled down to fit the workspace; its content is a
//   canvas the size of the stream, scaled to the window (letterboxed);
// - a VideoDecoder (hardware preferred, optimizeForLatency) decodes each
//   FRAME, and its output callback draws the picture at once. The stream has
//   one key frame, then intra refresh: no frame may be dropped, so FRAMEs
//   wait for the decoder's configuration;
// - input while the window has the focus (its content holds the DOM focus):
//   keys as X keysym names of the US layout's keys (by KeyboardEvent.code;
//   X applies Shift itself), the pointer and its buttons (wheel: 4 to 7, one
//   click a notch: WHEEL_PX of pixel deltas, as trackpads send them) at the
//   stream's coordinates. Losing the focus or the pointer (pointercancel)
//   releases what is held. The page's shortcuts (keys.ts) listen first;
// - closing the window ends the app (session.close(): kwapp stops it); the
//   window goes at the app's exit, and the guest's kwapp exits with its status;
//   a decoder that fails says so over the picture (the rest is only counted);
// - stats (the corner button): frames a second, decode time, bitrate, and
//   encoded to shown through the pings' clock offset. KW.apps reads them.
import type { AppMeta } from "./apps/types.ts";
import { GpuIcon } from "./components/icons.tsx";
import { APPLE } from "./keys.ts";
import { wallNow, type AppConfig, type AppSession } from "./sdk.ts";
import { wm, wm$ } from "./wm.ts";

/** The windows' kind (wm.ts appId) and descriptor. */
const KWAPP: AppMeta = { id: "kwapp", title: "Native app", glyph: GpuIcon };
/** Room kept round a new window (px, each side), and the title bar's height. */
const MARGIN = 32, TITLE_H = 34;
const STATS_MS = 1000, PING_MS = 2000;
/** Wheel deltas that make one X scroll click: pixels (a mouse notch is about 100 in Chrome), lines. */
const WHEEL_PX = 100, WHEEL_LINES = 3;

/** US-layout keys by KeyboardEvent.code that are not KeyX, DigitN, FN or NumpadN. */
const KEYSYMS: Record<string, string> = {
	Minus: "minus", Equal: "equal", BracketLeft: "bracketleft", BracketRight: "bracketright", Backslash: "backslash",
	Semicolon: "semicolon", Quote: "apostrophe", Backquote: "grave", Comma: "comma", Period: "period", Slash: "slash",
	IntlBackslash: "less", Space: "space", Enter: "Return", Tab: "Tab", Backspace: "BackSpace", Escape: "Escape",
	Delete: "Delete", Insert: "Insert", Home: "Home", End: "End", PageUp: "Prior", PageDown: "Next",
	ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
	ShiftLeft: "Shift_L", ShiftRight: "Shift_R", ControlLeft: "Control_L", ControlRight: "Control_R",
	AltLeft: "Alt_L", AltRight: "Alt_R", MetaLeft: "Super_L", MetaRight: "Super_R", CapsLock: "Caps_Lock",
	NumLock: "Num_Lock", ScrollLock: "Scroll_Lock", Pause: "Pause", PrintScreen: "Print", ContextMenu: "Menu",
	NumpadAdd: "KP_Add", NumpadSubtract: "KP_Subtract", NumpadMultiply: "KP_Multiply", NumpadDivide: "KP_Divide",
	NumpadDecimal: "KP_Decimal", NumpadEnter: "KP_Enter", NumpadEqual: "KP_Equal",
};

/** The X keysym name of a key, by its code; undefined for keys X has no name for here. */
function keysym(code: string): string | undefined {
	let m: RegExpMatchArray | null;
	if ((m = code.match(/^Key([A-Z])$/))) return m[1]!.toLowerCase();
	if ((m = code.match(/^Digit(\d)$/))) return m[1];
	if ((m = code.match(/^Numpad(\d)$/))) return `KP_${m[1]}`;
	if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
	return KEYSYMS[code];
}

/** A window's numbers, as KW.apps gives them and its stats line shows them. */
export interface AppStats {
	argv: string[];
	node: string;
	codec: string;
	width: number;
	height: number;
	/** Decoded and drawn, in all and in the last second. */
	frames: number;
	fps: number;
	/** decode() to the output callback, the last second's mean (ms). */
	decodeMs: number;
	/** The last second's stream, Mbit/s. */
	mbps: number;
	/** Encoded on the node to drawn here, the last second's mean (ms), through the clock offset; NaN before a ping's answer. */
	latencyMs: number;
	/** The best ping round trip (ms). */
	rttMs: number;
	/** Frames given to the decoder and not out yet (it falls behind when this grows). */
	queued: number;
	/** The decoder: hardware preferred and supported, or what the browser picked. */
	hardware: boolean;
	errors: number;
}

const open = new Map<string, () => AppStats>();
let seq = 0;

/** createKernel's onApp (see the top). */
export function openAppWindow(app: AppSession, info: { argv: string[]; node: string }): void {
	const id = `kwapp-${++seq}`;
	const el = document.createElement("div");
	el.tabIndex = 0;
	el.className = "absolute inset-0 overflow-hidden bg-black outline-none";
	const canvas = document.createElement("canvas");
	canvas.className = "block h-full w-full object-contain";
	el.append(canvas);
	const statsEl = document.createElement("div");
	statsEl.className = "pointer-events-none absolute left-2 top-2 hidden rounded bg-black/70 px-2 py-1 font-mono text-[11px] leading-4 text-white whitespace-pre";
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.title = "Stats";
	toggle.textContent = "i";
	toggle.className = "absolute right-2 top-2 h-6 w-6 rounded-full bg-black/50 font-mono text-xs text-white opacity-40 hover:opacity-100";
	const notice = document.createElement("div");
	notice.hidden = true;
	notice.className = "absolute inset-x-0 bottom-0 bg-black/70 px-3 py-2 font-sans text-[12px] text-white";
	el.append(statsEl, toggle, notice);
	const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true })!;

	let cfg: AppConfig | null = null;
	let decoder: VideoDecoder | null = null;
	let hardware = false;
	// FRAMEs that came while the decoder was being configured (none may be dropped: see the top).
	let waiting: EncodedVideoChunk[] | null = null;
	// The frames given to the decoder, in order: it outputs them in order, so those before an output's are gone.
	const sent: { timestamp: number; at: number; encoded: number }[] = [];
	const total = { frames: 0, errors: 0 };
	let sec = { frames: 0, bytes: 0, decodeMs: 0, latencyMs: 0, latencyN: 0 };
	let shown: AppStats | null = null;
	let ended = false, broken = false;

	const stats = (): AppStats => shown ?? snapshot(0);
	const snapshot = (ms: number): AppStats => ({
		argv: info.argv, node: info.node, codec: cfg?.codec ?? "", width: cfg?.width ?? 0, height: cfg?.height ?? 0,
		frames: total.frames, fps: ms ? (sec.frames * 1000) / ms : 0, decodeMs: sec.frames ? sec.decodeMs / sec.frames : NaN,
		mbps: ms ? (sec.bytes * 8) / ms / 1000 : 0, latencyMs: sec.latencyN ? sec.latencyMs / sec.latencyN : NaN,
		rttMs: app.clock.rtt, queued: sent.length, hardware, errors: total.errors,
	});
	let last = performance.now();
	const tick = setInterval(() => {
		const now = performance.now();
		shown = snapshot(now - last);
		last = now;
		sec = { frames: 0, bytes: 0, decodeMs: 0, latencyMs: 0, latencyN: 0 };
		if (!statsEl.classList.contains("hidden")) {
			const s = shown, f = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "-");
			statsEl.textContent = `${s.width}x${s.height} ${s.codec} ${hardware ? "hw" : "sw?"} on ${s.node}\n` +
				`${f(s.fps, 0)} fps  ${f(s.mbps)} Mbit/s\ndecode ${f(s.decodeMs)} ms  encoded→shown ${f(s.latencyMs)} ms\nrtt ${f(s.rttMs)} ms  ${s.queued} queued` +
				(s.errors ? `  ${s.errors} errors` : "");
		}
	}, STATS_MS);
	const pinger = setInterval(() => app.ping(), PING_MS);
	app.ping();
	toggle.addEventListener("pointerdown", (e) => e.stopPropagation());
	toggle.addEventListener("click", () => {
		statsEl.classList.toggle("hidden");
		el.focus({ preventScroll: true });
	});

	const output = (frame: VideoFrame) => {
		const now = performance.now();
		let t = sent.shift();
		while (t && t.timestamp !== frame.timestamp) t = sent.shift();
		if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
			canvas.width = frame.displayWidth;
			canvas.height = frame.displayHeight;
		}
		ctx.drawImage(frame, 0, 0);
		frame.close();
		total.frames++;
		sec.frames++;
		if (t) {
			sec.decodeMs += now - t.at;
			if (app.clock.samples) {
				sec.latencyMs += wallNow() + app.clock.offset - t.encoded;
				sec.latencyN++;
			}
		}
	};
	const configure = async (c: AppConfig) => {
		const base: VideoDecoderConfig = { codec: c.codec, description: c.description, codedWidth: c.width, codedHeight: c.height, optimizeForLatency: true };
		const hw = { ...base, hardwareAcceleration: "prefer-hardware" as const };
		hardware = !!(await VideoDecoder.isConfigSupported(hw).catch(() => null))?.supported;
		if (ended || broken) return;
		decoder ??= new VideoDecoder({
			output,
			error: (e) => failed(`decoder: ${e.message}`),
		});
		decoder.configure(hardware ? hw : base);
		for (const chunk of waiting ?? []) decoder.decode(chunk);
		waiting = null;
	};

	app.onConfig = (c) => {
		const first = !cfg;
		cfg = c;
		waiting ??= [];
		void configure(c).catch((e: unknown) => failed((e as Error).message));
		if (first) openWindow(c);
	};
	app.onFrame = (f) => {
		// A decoder that failed is closed: the rest of the stream is only counted.
		if (ended || broken) return;
		const timestamp = Math.round(f.encoded * 1000);
		const chunk = new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp, data: f.data });
		sec.bytes += f.data.length;
		sent.push({ timestamp, at: performance.now(), encoded: f.encoded });
		if (waiting || !decoder) (waiting ??= []).push(chunk);
		else decoder.decode(chunk);
	};

	/** The decoder failed or was refused: it is closed, the rest of the stream is only counted; said over the picture. */
	const failed = (why: string) => {
		total.errors++;
		sent.length = 0;
		console.error(`kwapp ${info.argv[0]}: ${why}`);
		broken = true;
		if (decoder && decoder.state !== "closed") decoder.close();
		notice.textContent = `The picture stopped: ${why}`;
		notice.hidden = false;
	};

	// ---- input ----------------------------------------------------------------------
	const keys = new Set<string>(), buttons = new Set<number>();
	const key = (sym: string, down: boolean) => {
		if (down) keys.add(sym);
		else if (!keys.delete(sym)) return;
		app.input(`k ${sym} ${down ? 1 : 0}`);
	};
	const letGo = () => {
		for (const s of [...keys]) key(s, false);
		for (const b of [...buttons]) button(b, false);
	};
	const onKey = (e: KeyboardEvent) => {
		const sym = keysym(e.code);
		if (!sym) return;
		e.preventDefault();
		e.stopPropagation();
		const down = e.type === "keydown";
		key(sym, down);
		// No keyup comes for keys released while ⌘ is held (Apple): they go up with it.
		if (APPLE && !down && e.key === "Meta") letGo();
	};
	el.addEventListener("keydown", onKey);
	el.addEventListener("keyup", onKey);
	el.addEventListener("blur", letGo);

	/** A pointer's position in the stream, the canvas letterboxed in its box (object-contain). */
	const at = (e: { clientX: number; clientY: number }): [number, number] | null => {
		if (!cfg) return null;
		const r = canvas.getBoundingClientRect(), s = Math.min(r.width / cfg.width, r.height / cfg.height);
		if (!(s > 0)) return null;
		const x = (e.clientX - r.left - (r.width - cfg.width * s) / 2) / s, y = (e.clientY - r.top - (r.height - cfg.height * s) / 2) / s;
		return [Math.min(cfg.width - 1, Math.max(0, Math.floor(x))), Math.min(cfg.height - 1, Math.max(0, Math.floor(y)))];
	};
	let lastPos = "";
	const move = (e: PointerEvent | WheelEvent) => {
		const p = at(e);
		if (!p || `${p}` === lastPos) return;
		lastPos = `${p}`;
		app.input(`m ${p[0]} ${p[1]}`);
	};
	const button = (b: number, down: boolean) => {
		if (down) buttons.add(b);
		else if (!buttons.delete(b)) return;
		app.input(`b ${b} ${down ? 1 : 0}`);
	};
	// DOM buttons 0, 1, 2 (main, middle, secondary) are X's 1, 2, 3; 3 and 4 (back, forward) 8 and 9.
	const X_BUTTON = [1, 2, 3, 8, 9];
	canvas.addEventListener("pointermove", move);
	canvas.addEventListener("pointerdown", (e) => {
		el.focus({ preventScroll: true });
		canvas.setPointerCapture(e.pointerId);
		move(e);
		const b = X_BUTTON[e.button];
		if (b) button(b, true);
		e.preventDefault();
	});
	canvas.addEventListener("pointerup", (e) => {
		move(e);
		const b = X_BUTTON[e.button];
		if (b) button(b, false);
	});
	// A pointer the browser took (a touch turned into a scroll, a stylus out of range): nothing stays pressed.
	canvas.addEventListener("pointercancel", () => {
		for (const b of [...buttons]) button(b, false);
	});
	canvas.addEventListener("contextmenu", (e) => e.preventDefault());
	// Wheel deltas, summed until they make a notch (trackpads send many small ones).
	const wheel = { x: 0, y: 0 };
	const clicks = (axis: "x" | "y", d: number, unit: number, less: number, more: number) => {
		wheel[axis] += d / unit;
		for (; Math.abs(wheel[axis]) >= 1; wheel[axis] -= Math.sign(wheel[axis])) {
			const b = wheel[axis] < 0 ? less : more;
			app.input(`b ${b} 1`);
			app.input(`b ${b} 0`);
		}
	};
	canvas.addEventListener("wheel", (e) => {
		e.preventDefault();
		move(e);
		const unit = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? WHEEL_PX : e.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINES : 1;
		clicks("y", e.deltaY, unit, 4, 5);
		clicks("x", e.deltaX, unit, 6, 7);
	}, { passive: false });

	// ---- the window -----------------------------------------------------------------
	function openWindow(c: AppConfig): void {
		const area = wm$.get().area;
		const aw = area.w > 0 ? area.w : innerWidth, ah = area.h > 0 ? area.h : innerHeight - 64;
		const s = Math.min(1, (aw - 2 * MARGIN) / c.width, (ah - 2 * MARGIN - TITLE_H) / c.height);
		const w = Math.max(200, Math.floor(c.width * s)), h = Math.max(150, Math.floor(c.height * s) + TITLE_H);
		canvas.width = c.width;
		canvas.height = c.height;
		open.set(id, stats);
		wm.open({
			id, appId: KWAPP.id, meta: KWAPP, title: `${c.title || info.argv[0]} (${info.node})`, dockId: `dock-${id}`,
			content: el, x: Math.max(0, Math.round((aw - w) / 2)), y: Math.max(0, Math.round((ah - h) / 2)), w, h, minW: 160, minH: 120,
			// The app decides: the window goes at its exit.
			onClose: () => { app.close(); return false; },
			onFocus: () => requestAnimationFrame(() => { if (!el.contains(document.activeElement)) el.focus({ preventScroll: true }); }),
			onBlur: letGo,
		});
	}

	void app.exit.then(() => {
		ended = true;
		clearInterval(tick);
		clearInterval(pinger);
		if (decoder && decoder.state !== "closed") decoder.close();
		open.delete(id);
		if (wm.get(id)) wm.remove(id);
	});
}

/** KW.apps, for tests: the open windows' numbers. */
export const appsApi = {
	list: (): (AppStats & { id: string })[] => [...open].map(([id, s]) => ({ id, ...s() })),
};
