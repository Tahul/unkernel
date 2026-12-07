// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A native GPU app on a kwnode (node/README.md, Native GPU apps): the
// node's `kwapp` runs the program in a headless X server on its GPU and
// streams its screen, encoded by NVENC, on an EXEC stream's stdout; input
// lines go back on its stdin. openApp() gives the stream's records as they
// come, and the clock offset its pings measure (the server's wall clock in
// the frames, against this side's). On the thread that holds the node; the
// EXEC stream closes when the app ends, whoever ends it.

import type { KwNode } from "../kwnode.ts";
import { ByteQueue } from "./bytes.ts";
import { EXEC_EOF, EXEC_STDIN, execMessage, execRequest, readExec } from "./exec.ts";

export interface AppOptions {
	/** The program and its arguments. */
	argv: string[];
	env: Record<string, string>;
	/** Under /kw (the node's default otherwise). */
	cwd: string;
	/** WxH, default 1920x1080. */
	size?: string;
	/** Frames a second (the capture rate), default 120. */
	fps?: number;
	codec?: "h264" | "hevc";
	/** Mbit/s at most; default 30. */
	bitrate?: number;
}

/** A VideoDecoder's configuration (codec, size, the avcC or hvcC). */
export interface AppConfig {
	codec: string;
	width: number;
	height: number;
	fps: number;
	title: string;
	description: Uint8Array;
}

export interface AppFrame {
	key: boolean;
	/** When it came out of the encoder, the node's wall clock in ms. */
	encoded: number;
	/** One access unit, length-prefixed NAL units (as the description says). */
	data: Uint8Array;
}

export interface AppSession {
	onConfig?: (c: AppConfig) => void;
	onFrame?: (f: AppFrame) => void;
	/** The program's and kwapp's stderr. */
	onStderr?: (b: Uint8Array) => void;
	/** An input line for kwapp (`m X Y`, `b BUTTON 1|0`, `k KEYSYM 1|0`), without its newline. */
	input(line: string): void;
	/** The best round trip so far (ms) and the node's wall clock minus this side's (wallNow()), from pings. */
	readonly clock: { rtt: number; offset: number; samples: number };
	/** Sends a ping (the clock updates at its answer). */
	ping(): void;
	/** Ends the program: kwapp stops it at its stdin's end, then the exit comes. */
	close(): void;
	/** Its exit: the status, 128 + a signal's number, or an error kwapp or the node gave. */
	readonly exit: Promise<{ status: number } | { error: string }>;
}

/**
 * createKernel's `onApp`: shows an app the guest's `kwapp` started, on the
 * thread createKernel ran on. It sets the session's onConfig and onFrame at
 * once (the records follow), calls close() to end the app (its window
 * closed), and takes the window away at the exit; onStderr is the command's.
 */
export type AppOpener = (app: AppSession, info: { argv: string[]; node: string }) => void;

/** This side's wall clock in ms, finer than Date.now(). */
export const wallNow = (): number => performance.timeOrigin + performance.now();

const CONFIG = 1, FRAME = 2, PONG = 3;
const enc = new TextEncoder(), dec = new TextDecoder();

/** Starts `kwapp` with the program on `node` (it offers exec with the GPU). */
export async function openApp(node: KwNode, o: AppOptions): Promise<AppSession> {
	const argv = ["kwapp", "--size", o.size ?? "1920x1080", "--fps", String(o.fps ?? 120), "--codec", o.codec ?? "h264",
		"--bitrate", String(o.bitrate ?? 30), "--", ...o.argv];
	const s = await node.openStream("exec", execRequest({ argv, env: o.env, cwd: o.cwd }));
	const w = s.writable.getWriter();
	const write = (line: string) => void w.write(execMessage(EXEC_STDIN, enc.encode(line + "\n"))).catch(() => {});
	const clock = { rtt: Infinity, offset: 0, samples: 0 };
	const session: AppSession = {
		input: write,
		clock,
		ping: () => write(`p ${wallNow()}`),
		close: () => void w.write(execMessage(EXEC_EOF)).catch(() => {}),
		exit: undefined as unknown as AppSession["exit"],
	};
	const records = new ByteQueue();
	const stdout = (b: Uint8Array) => {
		records.push(b);
		for (let r = records.record(false); r; r = records.record(false)) {
			const p = r.payload;
			const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
			if (r.type === CONFIG) {
				const c = JSON.parse(dec.decode(p)) as Omit<AppConfig, "description"> & { description: string };
				session.onConfig?.({ ...c, description: Uint8Array.from(atob(c.description), (ch) => ch.charCodeAt(0)) });
			} else if (r.type === FRAME && p.length >= 9) {
				session.onFrame?.({ key: (p[0]! & 1) !== 0, encoded: dv.getFloat64(1, true), data: p.subarray(9) });
			} else if (r.type === PONG && p.length >= 16) {
				const sent = dv.getFloat64(0, true), now = wallNow(), rtt = now - sent;
				clock.samples++;
				// The fastest round trip bounds the offset best: the node answered within it.
				if (rtt <= clock.rtt) {
					clock.rtt = rtt;
					clock.offset = dv.getFloat64(8, true) - (sent + now) / 2;
				}
			}
		}
	};
	(session as { exit: AppSession["exit"] }).exit = readExec(s.readable, { stdout, stderr: (b) => session.onStderr?.(b) })
		.then((end) => ("signal" in end ? { status: 128 + end.signal } : end), (e: unknown) => ({ error: (e as Error).message }))
		.finally(() => s.close());
	return session;
}
