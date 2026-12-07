// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead's registry: every program it started on a node, by a global id
// never reused. The head holds each running program's EXEC stream, so the
// program runs on whether clients are attached or not; its output goes to
// the attached clients and into a ring (ring.ts) that an attach replays.
// The registry is saved (store.ts) 100 ms after a burst of changes; at a
// restart the programs that were running are lost (their streams ended
// with the old process, and their nodes hung them up), except those with
// a restart policy.
//
// Supervision: a program with a restart policy keeps its id across runs;
// when a run ends (and the policy says so) the head waits (1 s, doubling
// after each run shorter than 10 s, up to 60 s), places it again (another
// node if its node is gone, unless it was pinned) and starts it there.
// A signal or hangup through the head ends its supervision.
//
// Clients: an attached client gets the program's output; one whose socket
// holds more than 8 MiB is detached. A client that goes (gone()) is
// detached from everything, its waits dropped and the programs it owns
// hung up, also one whose start completes after it went.
// Single-threaded; every await is followed by a check that the program
// was not stopped meanwhile (`spec` cleared, state no longer "restarting").

import type { KwNodeStream } from "../../js/core/kwnode.ts";
import { HEAD_STDERR, HEAD_STDOUT, headIo, type KwHeadProgram, type KwHeadStart } from "../../js/core/kwhead.ts";
import { EXEC_EOF, EXEC_ERROR, EXEC_EXIT, EXEC_RESIZE, EXEC_SIGNAL, EXEC_STDERR, EXEC_STDIN, EXEC_STDOUT, PATH, execMessage, execMessages, execRequest, execRun } from "./exec.ts";
import type { HeadNode } from "./nodes.ts";
import { Ring } from "./ring.ts";
import { readState, writeState, type Saved } from "./store.ts";

export interface Timing {
	/** The first wait before a supervised program starts again; it doubles after each short run, up to `backoffMaxMs`. */
	backoffMs: number;
	backoffMaxMs: number;
	/** A run at least this long resets the wait. */
	stableMs: number;
	/** After the head's own start, the nodes' connections first. */
	resumeMs: number;
}

export const TIMING: Timing = { backoffMs: 1000, backoffMaxMs: 60_000, stableMs: 10_000, resumeMs: 5000 };

/** Where a program's next run goes: its node (pinned) or the head's choice, and the choice's summary. `lost`: the node its last run was lost on. */
export type Placer = (spec: KwHeadStart, lost?: string) => Promise<{ link: HeadNode; placed?: string }>;
/** Programs kept; the oldest ended ones go first. Ended programs keep their output, the newest RINGS_KEPT. */
const KEEP = 1000, RINGS_KEPT = 64;
/** A client whose socket holds more than this is detached (it does not read). */
const MAX_BUFFERED = 8 << 20;
const SAVE_MS = 100;
/** Program ids reserved on disk at a time (#takeId). */
const ID_BLOCK = 64;

/** An attached client (a session, session.ts). */
export interface Client {
	send(msg: string | Uint8Array): void;
	readonly buffered: number;
	/** Its connection ended (gone() was or is about to be called). */
	readonly closed: boolean;
}

class Program {
	readonly rec: KwHeadProgram;
	readonly ring: Ring;
	readonly clients = new Set<Client>();
	/** The client that started it, when it is not detached: it is hung up when that client goes. */
	owner: Client | undefined;
	waiters = new Map<Client, ((p: KwHeadProgram) => void)[]>();
	link: HeadNode | undefined;
	stream: KwNodeStream | undefined;
	writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
	/** A program with a restart policy: what starts it again, while it is supervised. */
	spec: KwHeadStart | undefined;
	retry: ReturnType<typeof setTimeout> | undefined;
	backoff = 0;

	constructor(rec: KwHeadProgram, ringBytes: number) {
		this.rec = rec;
		this.ring = new Ring(ringBytes);
	}

	get running(): boolean {
		return this.rec.state === "running";
	}

	/** Ended for good (not running, nor between two runs). */
	get ended(): boolean {
		return this.rec.state !== "running" && this.rec.state !== "restarting";
	}

	view(): KwHeadProgram {
		return { ...this.rec, attached: this.clients.size, output: this.ring.total };
	}

	write(type: number, payload?: Uint8Array): void {
		this.writer?.write(execMessage(type, payload)).catch(() => {});
	}
}

export class Registry {
	#programs = new Map<number, Program>();
	#next = 1;
	/** Ids below this are reserved on disk (#takeId). */
	#reserved = 0;
	#path: string;
	#ringBytes: number;
	#log: (msg: string) => void;
	#saving: ReturnType<typeof setTimeout> | undefined;
	#placer: Placer;
	#timing: Timing;
	#closed = false;

	constructor(path: string, ringBytes: number, log: (msg: string) => void, placer: Placer, timing: Timing = TIMING) {
		this.#path = path;
		this.#ringBytes = ringBytes;
		this.#log = log;
		this.#placer = placer;
		this.#timing = timing;
	}

	/** Reads the saved registry: what was running is lost now, or starts again soon if supervised. */
	load(): void {
		const saved = readState(this.#path, this.#log);
		if (!saved) return;
		this.#next = saved.next;
		let lost = 0, resumed = 0;
		for (const { spec, ...rec } of saved.programs) {
			const live = rec.state === "running" || rec.state === "restarting";
			if (live && spec) {
				Object.assign(rec, { state: "restarting", last: "kwhead restarted", retryAt: Date.now() + this.#timing.resumeMs, stdin: false });
				resumed++;
			} else if (live) {
				Object.assign(rec, { state: "lost", ended: Date.now(), error: "kwhead restarted", stdin: false });
				lost++;
			}
			const p = new Program({ ...rec, attached: 0, restarts: rec.restarts ?? 0, run: rec.run ?? rec.started }, live && spec ? this.#ringBytes : 0);
			p.ring.total = rec.output;
			this.#programs.set(rec.id, p);
			this.#next = Math.max(this.#next, rec.id + 1);
			if (live && spec) {
				p.spec = spec;
				p.retry = setTimeout(() => void this.#relaunch(p), this.#timing.resumeMs);
			}
		}
		this.#log(`registry: ${saved.programs.length} programs, ${lost} that were running lost, ${resumed} supervised starting again`);
		this.#prune();
		if (lost || resumed) this.#save();
	}

	list(): KwHeadProgram[] {
		return [...this.#programs.values()].map((p) => p.view());
	}

	#get(id: unknown): Program {
		const p = typeof id === "number" ? this.#programs.get(id) : undefined;
		if (!p) throw new Error(`no program ${String(id)}`);
		return p;
	}

	/**
	 * Starts `req` on `link`; `client` is attached to it if `attach` (from
	 * its first byte), and owns it unless it is detached (a restart policy
	 * detaches it). `placed`: why the head chose `link`.
	 */
	async start(link: HeadNode, req: KwHeadStart, client: Client, who: string, attach: boolean, placed?: string): Promise<KwHeadProgram> {
		const stream = await open(link, req);
		const detach = !!req.detach || !!req.restart;
		const stdin = req.stdin ?? !detach;
		const now = Date.now();
		const p = new Program({
			id: this.#takeId(), node: link.config.name, argv: req.argv, cwd: req.cwd, tty: !!req.tty, client: who,
			started: now, run: now, restarts: 0, state: "running", detached: detach, attached: 0, stdin, output: 0,
			...(req.restart ? { restart: req.restart } : {}), ...(placed ? { placed } : {}),
		}, this.#ringBytes);
		if (req.restart) p.spec = { ...req, detach: true, stdin: false, tty: false };
		if (!detach) p.owner = client;
		if (attach && !client.closed) p.clients.add(client);
		this.#programs.set(p.rec.id, p);
		this.#run(p, link, stream, stdin);
		this.#log(`program ${p.rec.id} on ${p.rec.node}: ${JSON.stringify(p.rec.argv)} for ${who}${detach ? ", detached" : ""}${req.restart ? `, restart ${req.restart}` : ""}${placed ? ` (placed: ${placed})` : ""}`);
		// Its owner went while the stream opened: gone() did not see it.
		if (p.owner?.closed) this.hangup(p.rec.id);
		this.#prune();
		this.#save();
		return p.view();
	}

	/** A run of `p` on `stream` (its request written). */
	#run(p: Program, link: HeadNode, stream: KwNodeStream, stdin: boolean): void {
		p.link = link;
		p.stream = stream;
		p.writer = stream.writable.getWriter();
		if (!stdin) p.write(EXEC_EOF);
		// Its output comes in WebSocket messages, after the caller answered start.
		void this.#pump(p, stream);
	}

	async #pump(p: Program, stream: KwNodeStream): Promise<void> {
		let end: Partial<KwHeadProgram> = { state: "lost", error: `the stream from kwnode ${p.rec.node} ended` };
		try {
			for await (const { type, data } of execMessages(stream)) {
				if (type === EXEC_STDOUT || type === EXEC_STDERR) this.#output(p, type === EXEC_STDOUT ? HEAD_STDOUT : HEAD_STDERR, data);
				else if (type === EXEC_EXIT && data.length >= 2) end = data[0] === 0 ? { state: "exited", code: data[1]! } : { state: "killed", code: data[1]! };
				else if (type === EXEC_ERROR) end = { state: "failed", error: new TextDecoder().decode(data) };
			}
		} catch {}
		stream.close();
		if ((end.state === "failed" || (end.state === "exited" && end.code === 127)) && p.link) {
			// It did not start (127: the sandbox's exec failed). What the head assumed about the node may be stale: the command's lookup, its cwd made.
			p.link.lookups.forget(p.rec.argv[0]!);
			p.link.made.delete(p.rec.cwd);
		}
		this.#end(p, end);
	}

	#output(p: Program, stream: number, data: Uint8Array): void {
		p.ring.push(stream, data);
		if (!p.clients.size) return;
		const m = headIo(stream, p.rec.id, data);
		for (const c of p.clients) {
			if (c.buffered > MAX_BUFFERED) {
				p.clients.delete(c);
				c.send(JSON.stringify({ event: "detached", program: p.view(), reason: "detached: the client did not read its output" }));
			} else c.send(m);
		}
	}

	#end(p: Program, how: Partial<KwHeadProgram>): void {
		p.stream = p.writer = p.owner = p.link = undefined;
		if (this.#closed) return;
		if (p.spec && (p.rec.restart === "always" || !(how.state === "exited" && how.code === 0))) return this.#restartLater(p, how);
		p.spec = undefined;
		delete p.rec.retryAt;
		Object.assign(p.rec, how, { ended: Date.now(), stdin: false });
		const clients = [...p.clients];
		p.clients.clear();
		const view = p.view();
		const ev = JSON.stringify({ event: "exit", program: view });
		for (const c of clients) c.send(ev);
		for (const ws of p.waiters.values()) for (const w of ws) w(view);
		p.waiters.clear();
		this.#log(`program ${p.rec.id}: ${p.rec.state}${p.rec.code !== undefined ? ` ${p.rec.code}` : ""}${p.rec.error ? `: ${p.rec.error}` : ""}`);
		this.#prune();
		this.#save();
	}

	/** A supervised run ended: the next one after the backoff (the attached clients stay, and get a line about it). */
	#restartLater(p: Program, how: Partial<KwHeadProgram>): void {
		const now = Date.now(), t = this.#timing;
		p.backoff = !p.backoff || now - p.rec.run >= t.stableMs ? t.backoffMs : Math.min(t.backoffMaxMs, p.backoff * 2);
		const last = `${how.state}${how.code !== undefined ? ` ${how.code}` : ""}${how.error ? ` (${how.error})` : ""} on ${p.rec.node}`;
		Object.assign(p.rec, { state: "restarting", last, retryAt: now + p.backoff, stdin: false });
		this.#output(p, HEAD_STDERR, new TextEncoder().encode(`[kwhead] program ${p.rec.id}: ${last}; starting again in ${p.backoff / 1000} s\n`));
		this.#log(`program ${p.rec.id}: ${last}; again in ${p.backoff} ms`);
		p.retry = setTimeout(() => void this.#relaunch(p, how.state === "lost" ? p.rec.node : undefined), p.backoff);
		this.#save();
	}

	async #relaunch(p: Program, lost?: string): Promise<void> {
		p.retry = undefined;
		if (!p.spec) return;
		p.rec.run = Date.now();
		let stream: KwNodeStream, link: HeadNode, placed: string | undefined;
		try {
			({ link, placed } = await this.#placer(p.spec, lost));
			stream = await open(link, p.spec);
		} catch (e) {
			if (p.spec) this.#end(p, { state: "failed", error: (e as Error).message });
			return;
		}
		// Stopped while it was being placed.
		if (!p.spec || this.#closed) return stream.close();
		Object.assign(p.rec, { state: "running", node: link.config.name, restarts: p.rec.restarts + 1, ...(placed ? { placed } : {}) });
		delete p.rec.retryAt;
		this.#run(p, link, stream, false);
		this.#log(`program ${p.rec.id}: run ${p.rec.restarts + 1} on ${p.rec.node}${placed ? ` (placed: ${placed})` : ""}`);
		this.#save();
	}

	/** Its supervision ends; one waiting to start again ends now, `how`. */
	#unsupervise(p: Program, how: Partial<KwHeadProgram>): void {
		p.spec = undefined;
		if (p.rec.state !== "restarting") return;
		clearTimeout(p.retry);
		this.#end(p, how);
	}

	/**
	 * Attaches `client` to program `id`: the answer, then its kept output
	 * from offset `since` (clamped to what it has), then its output as it
	 * comes (or its end, if it ended).
	 */
	attach(id: unknown, client: Client, since: number, answer: (m: object) => void): void {
		const p = this.#get(id);
		since = Math.min(since, p.ring.total);
		const from = Math.max(since, p.ring.start);
		if (!p.ended) p.clients.add(client);
		answer({ program: p.view(), from, dropped: from - since });
		for (const c of p.ring.since(from)) client.send(headIo(c.stream, p.rec.id, c.data));
		if (p.ended) client.send(JSON.stringify({ event: "exit", program: p.view() }));
	}

	detach(id: unknown, client: Client): void {
		this.#get(id).clients.delete(client);
	}

	/** A client went: off every program, its waits dropped; the ones it owns are hung up. */
	gone(client: Client): void {
		for (const p of this.#programs.values()) {
			p.clients.delete(client);
			p.waiters.delete(client);
			if (p.owner === client) this.hangup(p.rec.id);
		}
	}

	#live(id: unknown): Program {
		const p = this.#get(id);
		if (p.ended) throw new Error(`program ${p.rec.id} is not running (${p.rec.state})`);
		return p;
	}

	/** Signals it, and ends its supervision. */
	signal(id: unknown, signo: unknown): void {
		if (typeof signo !== "number" || !Number.isInteger(signo) || signo < 1 || signo > 64) throw new Error("signo: 1 to 64");
		const p = this.#live(id);
		this.#unsupervise(p, { state: "killed", code: signo });
		p.write(EXEC_SIGNAL, Uint8Array.of(signo));
	}

	/** Its node hangs it up (SIGHUP, SIGKILL 5 s later), then reports how it ended; its supervision ends. */
	hangup(id: unknown): void {
		const p = this.#live(id);
		this.#unsupervise(p, { state: "killed", code: 1 });
		p.owner = undefined;
		p.writer?.close().catch(() => {});
		p.writer = undefined;
	}

	resize(id: unknown, cols: unknown, rows: unknown): void {
		const dim = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 0xffff;
		if (!dim(cols) || !dim(rows)) throw new Error("cols and rows: 1 to 65535");
		const b = new Uint8Array(4);
		new DataView(b.buffer).setUint16(0, cols as number, true);
		new DataView(b.buffer).setUint16(2, rows as number, true);
		this.#live(id).write(EXEC_RESIZE, b);
	}

	/** Its record once it ended; dropped if `client` goes first. */
	wait(id: unknown, client: Client): Promise<KwHeadProgram> {
		const p = this.#get(id);
		if (p.ended) return Promise.resolve(p.view());
		return new Promise((r) => {
			const ws = p.waiters.get(client);
			if (ws) ws.push(r);
			else p.waiters.set(client, [r]);
		});
	}

	/** stdin bytes (or its end) from an attached client; dropped once stdin is closed. */
	stdin(id: number, client: Client, data: Uint8Array | null): void {
		const p = this.#programs.get(id);
		if (!p?.running || !p.rec.stdin || !p.clients.has(client)) return;
		if (data) p.write(EXEC_STDIN, data);
		else {
			p.write(EXEC_EOF);
			p.rec.stdin = false;
		}
	}

	#prune(): void {
		const ended = [...this.#programs.values()].filter((p) => p.ended);
		for (const p of ended.slice(0, Math.max(0, this.#programs.size - KEEP))) this.#programs.delete(p.rec.id);
		for (const p of ended.slice(0, -RINGS_KEPT)) p.ring.forget();
	}

	/**
	 * A program id never handed out before, also across a crash: ids are
	 * reserved on disk a block at a time (a crash skips the rest of a block),
	 * so a start does not wait for a save of its own.
	 */
	#takeId(): number {
		if (this.#next >= this.#reserved) {
			this.#reserved = this.#next + ID_BLOCK;
			this.flush();
		}
		return this.#next++;
	}

	/** Saved soon (once for a burst of changes). */
	#save(): void {
		if (!this.#closed) this.#saving ??= setTimeout(() => this.flush(), SAVE_MS);
	}

	/** Saves now; `exact`: `next` as it is (a clean close), else the end of the reserved ids. */
	flush(exact = false): void {
		clearTimeout(this.#saving);
		this.#saving = undefined;
		const saved: Saved = { version: 1, next: exact ? this.#next : Math.max(this.#next, this.#reserved), programs: [...this.#programs.values()].map((p) => ({ ...p.view(), attached: 0, ...(p.spec ? { spec: p.spec } : {}) })) };
		try {
			writeState(this.#path, saved);
		} catch (e) {
			this.#log(`registry: cannot save ${this.#path}: ${(e as Error).message}`);
		}
	}

	/** The head stops: saved as it is (the running programs' runs end with the head), no more restarts. */
	close(): void {
		if (this.#closed) return;
		this.flush(true);
		this.#closed = true;
		for (const p of this.#programs.values()) clearTimeout(p.retry);
	}
}

/** An EXEC stream on `link` with `req` written (its cwd made first with mkcwd). */
async function open(link: HeadNode, req: KwHeadStart): Promise<KwNodeStream> {
	if (req.mkcwd && !link.made.has(req.cwd)) {
		const r = await execRun((request) => link.exec(request), { argv: ["mkdir", "-p", "--", req.cwd], env: { PATH }, cwd: "/kw" }, 30_000);
		if (r.code !== 0) throw new Error(`cannot make ${req.cwd} on ${link.config.name}${r.error ? `: ${r.error}` : ` (mkdir exited ${r.code})`}`);
		link.made.add(req.cwd);
	}
	return link.exec(execRequest(req));
}
