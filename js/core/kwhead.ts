// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Client of a kwhead (node/head/README.md): the machine's control plane, a
// daemon that keeps the kwnodes and the programs they run for clients, so
// that a program outlives the tab or CLI that started it.
//
//   const head = await KwHead.connect("ws://host:7445/#token=SECRET");
//   await head.nodes();                       // each node, up or not, and what it has free
//   const { program } = await head.start({ argv: ["make"], cwd: "/kw/src", env: {}, detach: true });
//   await head.attach(program!.id, { output: (s, b) => ..., done: (r) => ... });
//
// One WebSocket: requests and events are JSON text messages, a program's
// stdio binary ones (`u8 stream, u32 program, bytes`; node/head/README.md,
// Protocol). The daemon (node/head/kwhead.ts) imports these types.

export const KWHEAD_VERSION = 1;

/** A node as the head sees it (KwHead.nodes()). */
export interface KwHeadNode {
	name: string;
	/** The node's URL for clients, its token included: leases go to the node itself. */
	url: string;
	up: boolean;
	/** Why it is down. */
	error?: string;
	arch: string;
	/** Its cores and memory (what it had free at the head's connection plus what leases held then), and what no lease holds now. */
	cores: number;
	coresFree: number;
	ramBytes: number;
	ramFree: number;
	/** The leases there that hold cores or memory (not the head's own, nor a guest's for the GPU alone). */
	leases: number;
	gpuVk: boolean;
	gpuGl: boolean;
	exec: boolean;
	services: boolean;
	/** The last ping's round trip from the head, ms. */
	rttMs?: number;
	/** When the node last answered (ms since the epoch). */
	seen?: number;
	/** kwhead.toml's labels of the node (`labels = ["key=value"]`). */
	labels: Record<string, string>;
	/** Its programs see the GPU (node/README.md, Native GPU apps). */
	execGpu: boolean;
	/** What the machine has busy and free, measured there; absent before the first measurement, or on a node without exec. */
	load?: KwHeadLoad;
	/** The node's frames since it started (its STATS totals), and their rates over the last 5 s (bytes/s). */
	traffic?: { inBytes: number; outBytes: number; inRate: number; outRate: number };
}

/** A node's machine as a probe program the head keeps running there sees it, every 2 s (node/head/README.md, Placement). */
export interface KwHeadLoad {
	/** Its CPUs, and how many of them were busy over the last 2 s (/proc/stat). */
	cpus: number;
	busy: number;
	/** The 1-minute load average. */
	load1: number;
	memTotal: number;
	memAvailable: number;
	/** /kw's file system type there ("nfs4": over the network). */
	kwFs: string;
	/** Each GPU's use (%) and memory (MiB), from nvidia-smi. */
	gpus: { util: number; memUsed: number; memTotal: number }[];
	/** When (ms since the epoch). */
	at: number;
}

/** What a program needs of its node, for the head's placement. */
export interface KwHeadPlace {
	/** A node whose programs see the GPU. */
	gpu?: boolean;
	/** Only nodes with these labels. */
	labels?: Record<string, string>;
	/** Heavy on /kw: a node that reaches it over the network counts less. */
	io?: boolean;
	/** The cores it keeps busy (default 1). */
	cores?: number;
	/** The client's own round trips to the nodes (ms, by name): the distance is the client's (it reaches the node directly, as Docker's CLI does) instead of the head's (whose connection carries a program's stdio). */
	clientRtt?: Record<string, number>;
}

/** A node the placement considered: its score and the score's terms, or why it cannot run the program (no score). */
export interface KwHeadCandidate {
	node: string;
	score?: number;
	terms?: Record<string, number>;
	note: string;
}

/** The head's choice: a node, or `local` (the program is the guest's architecture: the client runs it itself), and why. */
export interface KwHeadPlacement {
	node?: string;
	/** The program's path, an ELF of the guest's architecture (aarch64) that no node runs. */
	local?: string;
	/** The best first. */
	candidates: KwHeadCandidate[];
	/** How long placing took, ms. */
	ms: number;
}

/** running (or restarting, between two runs of a program with a restart policy); then exited (`code` its status), killed (`code` the signal), failed (`error`: it did not start), or lost (its node or the head went away while it ran). */
export type KwHeadState = "running" | "restarting" | "exited" | "killed" | "failed" | "lost";

/** When the head starts a program again after it ended: on-failure (not after an exit with status 0), always. */
export type KwHeadRestart = "on-failure" | "always";

/** A program in the head's registry. */
export interface KwHeadProgram {
	/** The head's id, never reused. */
	id: number;
	node: string;
	argv: string[];
	cwd: string;
	tty: boolean;
	/** Who started it: the client's name and address. */
	client: string;
	/** ms since the epoch. */
	started: number;
	ended?: number;
	state: KwHeadState;
	code?: number;
	error?: string;
	/** It keeps running when its clients go (else it is hung up when the client that started it goes). */
	detached: boolean;
	/** Clients attached now. */
	attached: number;
	/** Its stdin is open (a client may write to it). */
	stdin: boolean;
	/** Bytes of output so far (stdout and stderr). */
	output: number;
	restart?: KwHeadRestart;
	/** Runs after the first. */
	restarts: number;
	/** When the current (or last) run started. */
	run: number;
	/** How the previous run ended (with a restart policy). */
	last?: string;
	/** When it starts again (restarting). */
	retryAt?: number;
	/** Why the head chose its node (the best scores), when it chose. */
	placed?: string;
}

/** KwHead.start()'s request: an EXEC request (node/PROTOCOL.md, Remote execution) and how the head keeps it. */
export interface KwHeadStart {
	/** The node's name; default the head's choice (`place`). */
	node?: string;
	place?: KwHeadPlace;
	/** Start it again when it ends (implies detach), on another node if its node is lost (unless `node` pins it). */
	restart?: KwHeadRestart;
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	/** Make `cwd` on the node first (mkdir -p). */
	mkcwd?: boolean;
	tty?: boolean;
	cols?: number;
	rows?: number;
	/** Keep it running when this client goes. Default false. */
	detach?: boolean;
	/** Keep its stdin open for clients; default !detach (else it reads EOF at once). */
	stdin?: boolean;
}

/** Where an attached program's stdio goes. */
export interface KwHeadIo {
	/** stdout (1) or stderr (2) bytes, the ones kept while detached first. */
	output(stream: 1 | 2, data: Uint8Array): void;
	/** The program ended (after its last output), or the attachment did (the connection, or the head detached a client that does not read). */
	done(result: KwHeadProgram | Error): void;
}

/** start()'s answer: the program, or `local` (placement.local: the client runs it itself), and the placement when the head chose. */
export interface KwHeadStarted {
	program?: KwHeadProgram;
	local?: string;
	placement?: KwHeadPlacement;
}

/** What attach() tells besides the program. */
export interface KwHeadAttached {
	program: KwHeadProgram;
	/** The output offset the replay starts at, and the bytes asked for that the ring no longer has. */
	from: number;
	dropped: number;
}

export class KwHeadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "KwHeadError";
	}
}

/** stdio messages: client to head, head to client. */
export const HEAD_STDIN = 1, HEAD_EOF = 2;
export const HEAD_STDOUT = 1, HEAD_STDERR = 2;

/** A binary message: `u8 type, u32 program, bytes`. */
export function headIo(type: number, program: number, data: Uint8Array = new Uint8Array(0)): Uint8Array<ArrayBuffer> {
	const m = new Uint8Array(5 + data.length);
	m[0] = type;
	new DataView(m.buffer).setUint32(1, program, true);
	m.set(data, 5);
	return m;
}

export interface KwHeadOptions {
	/** Overrides the URL's `#token=`. */
	token?: string;
	/** Shown in the registry as who started a program. */
	client?: string;
	/** Milliseconds to wait for the connection and the hello (default 10000). */
	timeout?: number;
}

/** A connection to a kwhead. */
export class KwHead {
	/** The head's name (kwhead.toml). */
	readonly name: string;
	#ws: WebSocket;
	#next = 1;
	#pending = new Map<number, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void }>();
	#io = new Map<number, KwHeadIo>();
	#closed = false;

	private constructor(ws: WebSocket, name: string) {
		this.#ws = ws;
		this.name = name;
	}

	/** Connects and presents the token. */
	static async connect(url: string, opts: KwHeadOptions = {}): Promise<KwHead> {
		const u = new URL(url);
		const token = opts.token ?? new URLSearchParams(u.hash.slice(1)).get("token") ?? "";
		u.hash = "";
		const timeout = opts.timeout ?? 10000;
		const ws = new WebSocket(u.href);
		ws.binaryType = "arraybuffer";
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
				timer = setTimeout(() => reject(new KwHeadError(`no answer from ${u.href} within ${timeout} ms`)), timeout);
				ws.onopen = () => ws.send(JSON.stringify({ op: "hello", version: KWHEAD_VERSION, token, client: opts.client ?? "unkernel" }));
				ws.onerror = () => reject(new KwHeadError(`cannot connect to ${u.href}`));
				ws.onclose = () => reject(new KwHeadError("the head closed the connection"));
				ws.onmessage = (e) => resolve(JSON.parse(String(e.data)) as Record<string, unknown>);
			});
			if (typeof hello.error === "string") throw new KwHeadError(`kwhead: ${hello.error}`);
			const head = new KwHead(ws, String(hello.name ?? "kwhead"));
			ws.onmessage = (e) => head.#receive(e.data as string | ArrayBuffer);
			ws.onclose = () => head.#down(new KwHeadError("the head closed the connection"));
			ws.onerror = null;
			return head;
		} catch (e) {
			ws.close();
			throw e;
		} finally {
			clearTimeout(timer);
		}
	}

	get closed(): boolean {
		return this.#closed;
	}

	#receive(data: string | ArrayBuffer): void {
		if (typeof data !== "string") {
			const b = new Uint8Array(data);
			const id = new DataView(data).getUint32(1, true);
			this.#io.get(id)?.output(b[0] === HEAD_STDERR ? 2 : 1, b.subarray(5));
			return;
		}
		const m = JSON.parse(data) as Record<string, unknown>;
		if (typeof m.id === "number") {
			const p = this.#pending.get(m.id);
			this.#pending.delete(m.id);
			if (typeof m.error === "string") p?.reject(new KwHeadError(`kwhead: ${m.error}`));
			else p?.resolve(m);
			return;
		}
		const prog = m.program as KwHeadProgram | undefined;
		if (!prog) return;
		const io = this.#io.get(prog.id);
		this.#io.delete(prog.id);
		if (m.event === "exit") io?.done(prog);
		else if (m.event === "detached") io?.done(new KwHeadError(`kwhead: ${String(m.reason)}`));
	}

	#down(e: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const p of this.#pending.values()) p.reject(e);
		this.#pending.clear();
		for (const io of this.#io.values()) io.done(e);
		this.#io.clear();
	}

	/** A request; `then` runs as its answer arrives, before any message after it. */
	#request<T>(op: string, args: Record<string, unknown> = {}, then?: (m: Record<string, unknown>) => void): Promise<T> {
		if (this.#closed) return Promise.reject(new KwHeadError("the connection to the head is closed"));
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, {
				resolve: (m) => {
					then?.(m);
					resolve(m as T);
				},
				reject,
			});
			this.#ws.send(JSON.stringify({ ...args, id, op }));
		});
	}

	/** The nodes, up or not, and what they have free. */
	async nodes(): Promise<KwHeadNode[]> {
		return (await this.#request<{ nodes: KwHeadNode[] }>("nodes")).nodes;
	}

	/** The registry: running programs, and the ended ones the head keeps. */
	async ps(): Promise<KwHeadProgram[]> {
		return (await this.#request<{ programs: KwHeadProgram[] }>("ps")).programs;
	}

	/**
	 * Starts a program, on `req.node` or where the head places it; with `io`
	 * this client is attached to it from its first byte. An ELF of the
	 * guest's architecture that no node runs is not started: `local`.
	 */
	async start(req: KwHeadStart, io?: KwHeadIo): Promise<KwHeadStarted> {
		return this.#request<KwHeadStarted>("start", { ...req, attach: !!io }, (m) => {
			const p = m.program as KwHeadProgram | undefined;
			if (io && p) this.#io.set(p.id, io);
		});
	}

	/** Where the head would start `argv` (a node's resources alone without it), and why. */
	async place(argv: string[] | undefined, cwd: string, env: Record<string, string>, place: KwHeadPlace = {}): Promise<KwHeadPlacement> {
		return (await this.#request<{ placement: KwHeadPlacement }>("place", { ...(argv ? { argv } : {}), cwd, env, place })).placement;
	}

	/**
	 * Attaches to program `id`: its output from offset `since` (default: all
	 * the ring keeps, up to 1 MiB) and then as it comes, and done() at its
	 * end. A program that ended gives its kept output and done() at once.
	 */
	attach(id: number, io: KwHeadIo, since = 0): Promise<KwHeadAttached> {
		return this.#request<KwHeadAttached>("attach", { program: id, since }, () => this.#io.set(id, io));
	}

	/** Stops receiving program `id`'s output; it keeps running (one that is not detached until the client that started it goes). */
	async detach(id: number): Promise<void> {
		this.#io.delete(id);
		await this.#request("detach", { program: id });
	}

	/** Sends signal `signo` to the program's process group; a restart policy ends. */
	async signal(id: number, signo: number): Promise<void> {
		await this.#request("signal", { program: id, signo });
	}

	/** Hangs the program up as its node does when a client goes: SIGHUP, SIGKILL 5 s later; a restart policy ends. */
	async hangup(id: number): Promise<void> {
		await this.#request("hangup", { program: id });
	}

	async resize(id: number, cols: number, rows: number): Promise<void> {
		await this.#request("resize", { program: id, cols, rows });
	}

	/** Waits until program `id` ends. */
	async wait(id: number): Promise<KwHeadProgram> {
		return (await this.#request<{ program: KwHeadProgram }>("wait", { program: id })).program;
	}

	/** Writes to the program's stdin (an attached client; ignored once it is closed). */
	stdin(id: number, data: Uint8Array): void {
		if (!this.#closed) this.#ws.send(headIo(HEAD_STDIN, id, data));
	}

	/** Closes the program's stdin. */
	eof(id: number): void {
		if (!this.#closed) this.#ws.send(headIo(HEAD_EOF, id));
	}

	/** Bytes sent and not yet on the wire. */
	get buffered(): number {
		return this.#ws.bufferedAmount;
	}

	close(): void {
		this.#down(new KwHeadError("closed"));
		this.#ws.close();
	}
}
