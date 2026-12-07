// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A stand-in for a node (HeadNode) in kwhead's tests: its EXEC streams are
// FakeRuns that a test drives by hand (output, exit, a lost stream), or
// that run the program on this machine (localExec). lose() is the node
// going away: it is down and its streams end.

import { spawn } from "node:child_process";
import type { KwHeadNode } from "../../../js/core/kwhead.ts";
import type { KwNodeStream } from "../../../js/core/kwnode.ts";
import { EXEC_EOF, EXEC_ERROR, EXEC_EXIT, EXEC_SIGNAL, EXEC_STDERR, EXEC_STDIN, EXEC_STDOUT, concat, execMessage, type ExecRequest } from "../exec.ts";
import type { HeadNode, NodeConfig } from "../nodes.ts";
import { Reservations } from "../place.ts";
import { Lookups } from "../resolve.ts";

/** One EXEC stream: what the head wrote, and what the test answers. */
export class FakeRun {
	readonly stream: KwNodeStream;
	readonly request: Promise<ExecRequest>;
	stdin: Uint8Array[] = [];
	eof = false;
	signals: number[] = [];
	/** The head closed its side (a hangup). */
	hungUp = false;
	ended = false;
	#ctl!: ReadableStreamDefaultController<Uint8Array>;
	#got!: (r: ExecRequest) => void;
	#events: (() => void)[] = [];
	/** Called at each message from the head (and at the end). */
	watch: (() => void) | undefined;

	constructor() {
		this.request = new Promise((r) => (this.#got = r));
		const readable = new ReadableStream<Uint8Array>({ start: (c) => void (this.#ctl = c) });
		let q: Uint8Array = new Uint8Array(0), asked = false;
		const writable = new WritableStream<Uint8Array>({
			write: (chunk) => {
				q = concat(q, chunk);
				for (;;) {
					if (!asked) {
						if (q.length < 4) return;
						const n = new DataView(q.buffer, q.byteOffset).getUint32(0, true);
						if (q.length < 4 + n) return;
						asked = true;
						this.#got(JSON.parse(new TextDecoder().decode(q.subarray(4, 4 + n))) as ExecRequest);
						q = q.slice(4 + n);
						continue;
					}
					if (q.length < 5) return;
					const n = new DataView(q.buffer, q.byteOffset + 1).getUint32(0, true);
					if (q.length < 5 + n) return;
					const type = q[0]!, data = q.slice(5, 5 + n);
					q = q.slice(5 + n);
					if (type === EXEC_STDIN) this.stdin.push(data);
					else if (type === EXEC_EOF) this.eof = true;
					else if (type === EXEC_SIGNAL) this.signals.push(data[0]!);
					this.#changed();
				}
			},
			close: () => {
				this.hungUp = true;
				this.#changed();
			},
		});
		this.stream = { readable, writable, close: () => this.end() };
	}

	#changed(): void {
		this.watch?.();
		for (const e of this.#events.splice(0)) e();
	}

	/** Resolves once `ok()` holds (checked at each message from the head). */
	async until(ok: () => boolean): Promise<void> {
		while (!ok()) await new Promise<void>((r) => this.#events.push(r));
	}

	#send(type: number, data: Uint8Array): void {
		if (!this.ended) this.#ctl.enqueue(execMessage(type, data));
	}

	out(text: string | Uint8Array, stream = EXEC_STDOUT): void {
		this.#send(stream === EXEC_STDERR ? EXEC_STDERR : EXEC_STDOUT, typeof text === "string" ? new TextEncoder().encode(text) : text);
	}

	exit(code: number): void {
		this.#send(EXEC_EXIT, Uint8Array.of(0, code));
		this.end();
	}

	killed(signo: number): void {
		this.#send(EXEC_EXIT, Uint8Array.of(1, signo));
		this.end();
	}

	error(why: string): void {
		this.#send(EXEC_ERROR, new TextEncoder().encode(why));
		this.end();
	}

	/** The stream ends (without EXIT: the program is lost). */
	end(): void {
		if (this.ended) return;
		this.ended = true;
		this.#ctl.close();
		this.#changed();
	}
}

/** Runs the request on this machine: stdout, stderr, stdin, signals, a hangup (SIGHUP), the exit status. */
export async function localExec(run: FakeRun): Promise<void> {
	const req = await run.request;
	const child = spawn(req.argv[0]!, req.argv.slice(1), { cwd: req.cwd, env: req.env, stdio: "pipe" });
	child.on("error", (e) => run.error(e.message));
	child.stdout.on("data", (b: Buffer) => run.out(new Uint8Array(b)));
	child.stderr.on("data", (b: Buffer) => run.out(new Uint8Array(b), EXEC_STDERR));
	let sent = 0, exited = false;
	const feed = () => {
		if (exited) return;
		for (; sent < run.stdin.length; sent++) child.stdin.write(run.stdin[sent]!);
		if (run.eof) child.stdin.end();
		for (const s of run.signals.splice(0)) child.kill(s);
		if (run.hungUp) child.kill("SIGHUP");
		if (run.ended) child.kill("SIGKILL");
	};
	child.stdin.on("error", () => {});
	child.on("close", (code, signal) => {
		exited = true;
		if (signal) run.killed(({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 9);
		else run.exit(code ?? 0);
	});
	run.watch = feed;
	feed();
}

export interface FakeNodeOptions {
	arch?: string;
	labels?: Record<string, string>;
	info?: Partial<KwHeadNode>;
	/** What each EXEC stream does (default: nothing; the test drives it). */
	handler?: (run: FakeRun) => void;
}

export class FakeNode implements HeadNode {
	readonly config: NodeConfig;
	readonly info: KwHeadNode;
	readonly made = new Set<string>();
	readonly lookups = new Lookups();
	readonly reserved = new Reservations();
	/** Every EXEC stream opened, in order. */
	readonly runs: FakeRun[] = [];
	handler: (run: FakeRun) => void;
	rechecks = 0;
	#opened: (() => void)[] = [];

	constructor(name: string, o: FakeNodeOptions = {}) {
		this.config = { name, url: `ws://${name}/`, clientUrl: `ws://${name}/`, labels: o.labels ?? {} };
		this.info = {
			name, url: this.config.clientUrl, up: true, arch: o.arch ?? "x86_64", cores: 8, coresFree: 8, ramBytes: 8 * 2 ** 30, ramFree: 8 * 2 ** 30, leases: 0,
			gpuVk: false, gpuGl: false, exec: true, services: false, labels: this.config.labels, execGpu: false, ...o.info,
		};
		this.handler = o.handler ?? (() => {});
	}

	async exec(request: Uint8Array): Promise<KwNodeStream> {
		if (!this.info.up) throw new Error(`kwnode ${this.config.name} is down (${this.info.error})`);
		const run = new FakeRun();
		// As a node takes it: the request with the OPEN.
		const w = run.stream.writable.getWriter();
		void w.write(request);
		w.releaseLock();
		this.runs.push(run);
		this.handler(run);
		for (const o of this.#opened.splice(0)) o();
		return run.stream;
	}

	async recheck(): Promise<void> {
		this.rechecks++;
	}

	/** Resolves once `n` streams were opened in all. */
	async opened(n: number): Promise<FakeRun> {
		while (this.runs.length < n) await new Promise<void>((r) => this.#opened.push(r));
		return this.runs[n - 1]!;
	}

	/** The node goes away: down, its streams end. */
	lose(): void {
		Object.assign(this.info, { up: false, error: "lost" });
		for (const r of this.runs) r.end();
	}

	/** It is back. */
	back(): void {
		this.info.up = true;
		delete this.info.error;
	}
}

/** A measured load (the probe's) for `node`. */
export function measured(node: FakeNode, busy: number, cpus = 8, gpus: { util: number; memUsed: number; memTotal: number }[] = []): void {
	node.info.load = { cpus, busy, load1: busy, memTotal: 16 * 2 ** 30, memAvailable: 8 * 2 ** 30, kwFs: "ext4", gpus, at: Date.now() };
}
