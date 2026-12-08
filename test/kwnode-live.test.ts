// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The SDK's kwnode side against a real kwnode on loopback (zig-out/bin/
// kwnode; Linux or macOS): leases joined from other connections, the swap
// disk (packed and plain), a guest TCP connection as a SERVICE stream with
// its back-pressure, kwrun's exit statuses, signals, stdin and directory,
// and the end of a lease. kwrun needs a node that runs programs (root,
// bubblewrap, kwuser and /kw, as test/kwnode.test.ts's EXEC test);
// skipped elsewhere. On macOS, EXEC streams of macOS's programs (as the
// user that runs the test) instead. The unit side: test/kwnode-sdk.test.ts.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KwNode } from "../js/core/kwnode.ts";
import { leaseOf, leaseRemoteCores } from "../js/core/kwnode/cores.ts";
import { ServiceNode, serviceConnection } from "../js/core/kwnode/service.ts";
import { NodeSwapDisk } from "../js/core/kwnode/swap.ts";
import { NodeVolumeDisk } from "../js/core/kwnode/volume.ts";
import { kwrunCommand } from "../js/core/kwnode/commands/kwrun.ts";
import { EXEC_EOF, EXEC_SIGNAL, EXEC_STDIN, execMessage, execRequest, readExec, type ExecEnd } from "../js/core/kwnode/exec.ts";
import type { HostCommandContext, HostCommandResult } from "../js/core/commands.ts";

const kwnodeBin = join(resolve(process.env.KW_ZIG_OUT ?? "zig-out"), "bin", "kwnode");
const dir = mkdtempSync(join(tmpdir(), "kwnode-live-"));
const TOKEN = "s3cret-live";
const darwin = process.platform === "darwin";
const skip = (process.platform !== "linux" && !darwin && "kwnode runs on Linux and macOS") || (!existsSync(kwnodeBin) && `no ${kwnodeBin} (zig build first)`);
const execSkip = skip || (darwin && "kwrun's /kw is Linux's (macOS: the EXEC test below)") || (process.getuid?.() !== 0 && "not root") || (!existsSync("/usr/bin/bwrap") && "no bubblewrap") || (!existsSync("/kw") && "no /kw") ||
	(spawnSync("id", ["-u", "kwuser"]).status !== 0 && "no kwuser");

async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	return port;
}

async function startNode(extra = "", env: Record<string, string> = {}, fixedPort?: number): Promise<{ proc: ChildProcess; url: string }> {
	const port = fixedPort ?? await freePort();
	const cfg = join(dir, `node-${port}.toml`);
	writeFileSync(cfg, `cores = 2\nram = "1G"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\n${extra}`);
	const proc = spawn(kwnodeBin, ["--config", cfg], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
	let log = "";
	proc.stderr!.on("data", (b: Buffer) => (log += b.toString()));
	const deadline = Date.now() + 10000;
	while (!log.includes("listening on")) {
		if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`kwnode did not start:\n${log}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	return { proc, url: `ws://127.0.0.1:${port}/#token=${TOKEN}` };
}

test("leases: remote cores leased, joined by other connections, ended with the leasing one", { skip, timeout: 60_000 }, async () => {
	const n = await startNode();
	try {
		const logs: string[] = [];
		const [r] = await leaseRemoteCores([n.url], 1, 2, (m) => logs.push(m));
		assert.ok(r, logs.join("\n"));
		assert.equal(r.first, 1);
		assert.equal(r.cores, 2);
		assert.ok(!logs.join("\n").includes(TOKEN), "no token in the log");
		const lease = leaseOf(r);
		assert.ok(lease.swapBytes > 0);
		const core = await KwNode.connect(n.url, { client: "core 1" });
		await core.join(lease, 1);
		// A second guest finds no cores free.
		const other = await KwNode.connect(n.url);
		assert.equal(other.offer.cores, 0);
		other.close();
		// The lease ends with the leasing connection: the joined one is closed by the node.
		r.node.close();
		for (let i = 0; ; i++) {
			if (await core.ping().then(() => false, () => true)) break;
			assert.ok(i < 100, "the joined connection outlived its lease");
			await new Promise((t) => setTimeout(t, 20));
		}
		const again = await KwNode.connect(n.url);
		assert.equal(again.offer.cores, 2);
		again.close();
	} finally {
		n.proc.kill();
	}
});

test("swap disk: pages written, packed or not, read back; discards read as zeros", { skip, timeout: 60_000 }, async () => {
	const n = await startNode();
	try {
		const [r] = await leaseRemoteCores([n.url], 1, 1, () => {});
		assert.ok(r);
		const disk = await NodeSwapDisk.join(leaseOf(r));
		assert.ok(disk.size >= 64 << 20);
		const PAGE = 4096;
		const data = new Uint8Array(64 * PAGE);
		for (let p = 0; p < 64; p++) if (p % 4) for (let i = 0; i < PAGE; i++) data[p * PAGE + i] = (p * 7 + i) & 0x3f;
		// Two views (as the block layer gives them), page-aligned: packed.
		await disk.write(1 << 20, [data.subarray(0, 10 * PAGE), data.subarray(10 * PAGE)]);
		// Unaligned: plain.
		await disk.write(3, [Uint8Array.of(1, 2, 3)]);
		const back = new Uint8Array(data.length);
		await disk.read(1 << 20, [back]);
		assert.deepEqual(back, data);
		const small = new Uint8Array(5);
		await disk.read(1, [small]);
		assert.deepEqual([...small], [0, 0, 1, 2, 3]);
		await disk.discard(1 << 20, 8 * PAGE);
		await disk.read(1 << 20, [back.subarray(0, 8 * PAGE)]);
		assert.deepEqual(back.subarray(0, 8 * PAGE), new Uint8Array(8 * PAGE));
		await assert.rejects(disk.read(disk.size, [new Uint8Array(PAGE)]), /swap I\/O failed/);
		const t = disk.traffic();
		assert.ok(t.frames.BLK_WRITEZ && t.frames.BLK_READZ && t.frames.BLK_WRITE, JSON.stringify(t.frames));
		assert.ok(t.frames.BLK_WRITEZ.sentBytes < data.length / 2, "packed");
		disk.close();
		r.node.close();
	} finally {
		n.proc.kill();
	}
});

test("services: a guest connection's 32 MiB each way arrive whole, the guest's held back by the node's socket", { skip, timeout: 60_000 }, async () => {
	// An echo service that reads slowly at first: the guest's bytes wait.
	let slow = true;
	const sockets: Socket[] = [];
	const echo = createServer((s) => {
		sockets.push(s);
		s.on("data", (b) => {
			if (!s.write(b)) s.pause();
			if (slow) {
				s.pause();
				setTimeout(() => s.resume(), 5);
			}
		});
		s.on("drain", () => s.resume());
		s.on("end", () => s.end());
	});
	await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
	let n: Awaited<ReturnType<typeof startNode>> | undefined;
	try {
		n = await startNode(`services = ["echo=tcp:127.0.0.1:${(echo.address() as AddressInfo).port}"]\n`);
		const node = await KwNode.connect(n.url);
		await node.lease();
		const total = 32 << 20, chunk = 64 << 10;
		const sent = createHash("sha256"), got = createHash("sha256");
		let received = 0, maxBuffered = 0, drains = 0;
		let resolveDone!: () => void;
		const done = new Promise<void>((r) => (resolveDone = r));
		let connected!: () => void;
		const ready = new Promise<void>((r) => (connected = r));
		let paused = false;
		const c = serviceConnection(new ServiceNode(node, n.url, () => {}), "echo", {
			onConnect: () => connected(),
			onData: (d) => {
				got.update(d);
				received += d.length;
				if (received >= total) resolveDone();
			},
			onEnd: () => {},
			onDrain: () => {
				drains++;
				paused = false;
			},
			onClose: (e) => assert.equal(e, null),
		});
		await ready;
		// As the guest's TCP: a window of 256 KiB less what is buffered.
		for (let o = 0, i = 0; o < total; o += chunk, i++) {
			while (c.buffered > (256 << 10)) {
				paused = true;
				await new Promise((r) => setTimeout(r, 1));
			}
			const b = new Uint8Array(chunk).fill(i & 255);
			b[0] = i >> 8;
			sent.update(b);
			c.write(b);
			maxBuffered = Math.max(maxBuffered, c.buffered);
			if (i === 128) slow = false;
		}
		c.end();
		await done;
		assert.equal(got.digest("hex"), sent.digest("hex"));
		assert.ok(maxBuffered < 8 << 20, `buffered at most ${maxBuffered}`);
		assert.ok(!paused);
		node.close();
		void drains;
	} finally {
		n?.proc.kill();
		for (const s of sockets) s.destroy();
		echo.close();
	}
});

/** A host command's context with the given stdin bytes; stdout and stderr collected. */
function command(args: string[], o: { stdin?: string; cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {}) {
	const out: string[] = [], err: string[] = [];
	const dec = new TextDecoder();
	const sink = (to: string[]) => new WritableStream<Uint8Array | string>({ write: (c) => void to.push(typeof c === "string" ? c : dec.decode(c)) });
	let fed = false;
	const c: HostCommandContext = {
		name: "kwrun", args, env: o.env ?? { USER: "root" }, cwd: o.cwd ?? "/", pid: 1, uid: 0, gid: 0,
		isTTY: { stdin: false, stdout: false, stderr: false }, cols: 0, rows: 0,
		stdin: new ReadableStream({
			pull: async (ctl) => {
				// The end right after the data: the node must take an EOF that comes with its request (node/src/proc.zig pump()).
				if (fed || o.stdin === undefined) return ctl.close();
				fed = true;
				ctl.enqueue(new TextEncoder().encode(o.stdin));
			},
		}, { highWaterMark: 0 }),
		stdout: sink(out), stderr: sink(err), signal: o.signal ?? new AbortController().signal,
	};
	return { c, out: () => out.join(""), err: () => err.join("") };
}

test("kwrun: status, signals, stdin, the directory under /kw, the environment kept to the allowed", { skip: execSkip, timeout: 60_000 }, async () => {
	const n = await startNode("exec = true\n");
	try {
		const node = await KwNode.connect(n.url);
		await node.lease();
		const kwrun = kwrunCommand([node]);
		const run = async (args: string[], o?: Parameters<typeof command>[1]): Promise<{ r: HostCommandResult; out: string; err: string }> => {
			const x = command(args, o);
			const r = await kwrun(x.c);
			return { r, out: x.out(), err: x.err() };
		};
		assert.equal((await run(["sh", "-c", "exit 7"])).r, 7);
		assert.deepEqual((await run(["sh", "-c", "kill -TERM $$"])).r, { signal: "TERM" });
		const cat = await run(["sh", "-c", "tr a-z A-Z; echo err >&2"], { stdin: "hello\n" });
		assert.equal(cat.out, "HELLO\n");
		assert.equal(cat.err, "err\n");
		// Outside /kw: the home, made once.
		assert.equal((await run(["pwd"], { cwd: "/root" })).out, "/kw/home/root\n");
		assert.equal((await run(["pwd"], { cwd: "/kw" })).out, "/kw\n");
		const env = await run(["sh", "-c", "echo $HOME $TERM ${SECRET:-none}"], { env: { USER: "root", TERM: "vt100", SECRET: "x" } });
		assert.equal(env.out, "/kw/home/root vt100 none\n");
		// A USER that is a path stays in /kw/home.
		assert.equal((await run(["sh", "-c", "echo $HOME"], { env: { USER: "../../etc" } })).out, "/kw/home/root\n");
		// A program the node cannot start: the node's status for it, as a shell's.
		const missing = await run(["no-such-program-kw"]);
		assert.equal(missing.r, 127, missing.err);
		// Ctrl-C: the stream closes and the node hangs the program up.
		const ac = new AbortController();
		const t0 = performance.now();
		const long = run(["sleep", "30"], { signal: ac.signal });
		await new Promise((r) => setTimeout(r, 300));
		ac.abort();
		await long;
		assert.ok(performance.now() - t0 < 5000);
		node.close();
	} finally {
		n.proc.kill();
	}
});

test("kwrun: a program costs one round trip, its request sent with the OPEN", { skip: execSkip, timeout: 60_000 }, async () => {
	const RTT = 300;
	const n = await startNode("exec = true\n", { KWNODE_NET: `rtt=${RTT}ms` });
	try {
		const node = await KwNode.connect(n.url, { net: `rtt=${RTT}ms` });
		await node.lease();
		const kwrun = kwrunCommand([node]);
		// Once in /kw (the home is made on the first run, a round trip of its own).
		await kwrun(command(["true"], { cwd: "/kw" }).c);
		const t0 = performance.now();
		assert.equal(await kwrun(command(["true"], { cwd: "/kw" }).c), 0);
		const ms = performance.now() - t0;
		// One round trip and the node's spawn, not two round trips.
		assert.ok(ms >= RTT && ms < 2 * RTT, `kwrun true: ${Math.round(ms)} ms at a ${RTT} ms round trip`);
		node.close();
	} finally {
		n.proc.kill();
	}
});

// macOS: any user but root, sandbox-exec, and the Xcode command-line tools for xcrun and swift.
const macExecSkip = skip || (!darwin && "macOS's programs") || (process.getuid?.() === 0 && "root") || (!existsSync("/usr/bin/sandbox-exec") && "no sandbox-exec");

test("EXEC on macOS: Xcode's tools, exit statuses and signals in Linux's numbers, the directory on a shared volume, a pty with zsh", { skip: macExecSkip, timeout: 120_000 }, async () => {
	const vdir = realpathSync(mkdtempSync(join(tmpdir(), "kwnode-exec-")));
	mkdirSync(join(vdir, "src"));
	const n = await startNode(`exec = true\nvolumes = ["kw=${vdir}:/kw"]\n`);
	try {
		const node = await KwNode.connect(n.url);
		await node.lease();
		assert.ok(node.offer.exec);
		const utf8 = new TextDecoder();
		/** One EXEC stream: `input` (messages, or a function of the output so far), until its end. */
		const run = async (argv: string[], o: { cwd?: string; env?: Record<string, string>; tty?: [number, number]; input?: Uint8Array[] | ((out: string) => Uint8Array[] | undefined) } = {}) => {
			const s = await node.openStream("exec", execRequest({ argv, env: { PATH: "/usr/local/bin:/usr/bin:/bin", ...o.env }, cwd: o.cwd ?? "/kw", ...(o.tty && { tty: true, cols: o.tty[0], rows: o.tty[1] }) }));
			const w = s.writable.getWriter();
			let out = "", err = "";
			const feed = (ms: Uint8Array[] | undefined) => ms?.forEach((m) => void w.write(m));
			feed(Array.isArray(o.input) ? o.input : o.tty ? undefined : [execMessage(EXEC_EOF)]);
			try {
				const end: ExecEnd = await readExec(s.readable, {
					stdout: (b) => {
						out += utf8.decode(b);
						if (typeof o.input === "function") feed(o.input(out));
					},
					stderr: (b) => void (err += utf8.decode(b)),
				});
				return { end, out, err };
			} finally {
				s.close();
			}
		};
		const text = (t: string) => new TextEncoder().encode(t);
		assert.deepEqual((await run(["uname", "-s"])).out, "Darwin\n");
		assert.deepEqual((await run(["sh", "-c", "exit 7"])).end, { status: 7 });
		assert.deepEqual((await run(["sh", "-c", "kill -TERM $$"])).end, { signal: 15 });
		// SIGUSR1 is 30 on macOS, 10 on Linux (the guest's): both ways.
		assert.deepEqual((await run(["sh", "-c", "kill -USR1 $$"])).end, { signal: 10 });
		const usr1 = await run(["sh", "-c", "trap 'echo usr1; exit 0' USR1; echo ready; while :; do sleep 0.05; done"], { input: (out) => (out === "ready\n" ? [execMessage(EXEC_SIGNAL, new Uint8Array([10]))] : undefined) });
		assert.deepEqual([usr1.out, usr1.end], ["ready\nusr1\n", { status: 0 }]);
		// The guest's /kw/src is the volume's directory; elsewhere, the home.
		assert.equal((await run(["pwd"], { cwd: "/kw/src" })).out, `${join(vdir, "src")}\n`);
		assert.equal((await run(["pwd"], { cwd: "/root" })).out, `${realpathSync(homedir())}\n`);
		const made = await run(["sh", "-c", "echo hi > made-on-mac"], { cwd: "/kw/src" });
		assert.deepEqual(made.end, { status: 0 });
		assert.ok(existsSync(join(vdir, "src", "made-on-mac")));
		// Xcode's tools: Mach services (CoreSimulator), the toolchain.
		if (spawnSync("xcrun", ["--find", "simctl"]).status === 0) {
			const sim = await run(["xcrun", "simctl", "list", "runtimes"]);
			assert.deepEqual(sim.end, { status: 0 }, sim.err);
			assert.match(sim.out, /^== Runtimes ==$/m);
		}
		if (spawnSync("xcrun", ["--find", "swift"]).status === 0) {
			const swift = await run(["swift", "--version"]);
			assert.deepEqual(swift.end, { status: 0 }, swift.err);
			assert.match(swift.out + swift.err, /Swift version \d+/);
		}
		// A pty: zsh, interactive, its size and a resize, ^C to the foreground job, exit status.
		const zdot = mkdtempSync(join(tmpdir(), "kwnode-zdot-"));
		writeFileSync(join(zdot, ".zshrc"), "PS1='%% '\n");
		let step = 0;
		const zsh = await run(["/bin/zsh", "-i"], {
			tty: [100, 30], env: { ZDOTDIR: zdot, TERM: "dumb" },
			input: (out) => {
				if (step === 0 && out.includes("% ")) return (step = 1, [execMessage(EXEC_STDIN, text("stty size\n"))]);
				if (step === 1 && out.includes("30 100")) return (step = 2, [execMessage(4, new Uint8Array([120, 0, 40, 0])), execMessage(EXEC_STDIN, text("stty size\n"))]);
				// ^C once the job runs (zsh made it the terminal's foreground process group).
				if (step === 2 && out.includes("40 120")) return (step = 3, [execMessage(EXEC_STDIN, text("sh -c 'echo started; exec sleep 30'; echo slept\n"))]);
				if (step === 3 && out.includes("started\r\n")) return (step = 4, [execMessage(EXEC_STDIN, text("\x03"))]);
				if (step === 4 && /\^C/.test(out)) return (step = 5, [execMessage(EXEC_STDIN, text("echo alive; exit 3\n"))]);
			},
		});
		assert.equal(step, 5, zsh.out);
		assert.match(zsh.out, /\r\nalive\r\n/);
		assert.doesNotMatch(zsh.out, /\r\nslept\r\n/);
		assert.deepEqual(zsh.end, { status: 3 }, zsh.out);
		node.close();
	} finally {
		n.proc.kill();
	}
});

// macOS: no root, and no mkfs needed (without mke2fs the image stays blank, for the guest to format).
const volSkip = skip || (!darwin && ((process.getuid?.() !== 0 && "not root") || (!existsSync("/usr/sbin/mkfs.ext4") && "no mkfs.ext4")));

test("volumes: a block volume made, claimed by one guest, many requests at once, resumed after the node restarts", { skip: volSkip, timeout: 120_000 }, async () => {
	const vdir = mkdtempSync(join(tmpdir(), "kwnode-vol-"));
	const cfg = `volumes = ["disk=${vdir}:256M:block"]\n`;
	let n = await startNode(cfg);
	try {
		const probe = await KwNode.connect(n.url);
		assert.ok(probe.offer.volumes);
		const [v] = await probe.volumes();
		assert.deepEqual([v!.name, v!.mode, v!.size, v!.holder], ["disk", "block", 256 << 20, ""]);
		assert.ok(existsSync(join(vdir, "disk.img")));
		const a = await NodeVolumeDisk.open(n.url, "disk", { holder: "tab a" });
		assert.equal(a.size, 256 << 20);
		// A second guest is told who holds it.
		await assert.rejects(NodeVolumeDisk.open(n.url, "disk", { holder: "tab b" }), /in use by tab a/);
		assert.equal((await probe.volumes())[0]!.holder, "tab a");
		// 64 writes of 128 KiB at once, then reads at once.
		const blocks = Array.from({ length: 64 }, (_, i) => new Uint8Array(128 << 10).fill(i + 1));
		await Promise.all(blocks.map((b, i) => a.write((1 << 20) + i * b.length, [b])));
		await a.flush();
		const back = blocks.map((b) => new Uint8Array(b.length));
		await Promise.all(back.map((b, i) => a.read((1 << 20) + i * b.length, [b])));
		for (let i = 0; i < 64; i++) assert.equal(back[i]![1000], i + 1);
		// Zero pages are holes on the node: 8 MiB of data written, the image holds about that.
		const zeros = new Uint8Array(1 << 20);
		await a.write(64 << 20, [zeros]);
		await a.discard(1 << 20, 4 << 20);
		const after = new Uint8Array(4096);
		await a.read(1 << 20, [after]);
		assert.equal(after[0], 0, "discarded: zeros");
		// The node restarts: I/O waits, the claim is resumed, nothing is lost.
		n.proc.kill("SIGKILL");
		await new Promise((r) => setTimeout(r, 300));
		const pending = a.read((5 << 20), [new Uint8Array(4096)]);
		n = await startNode(cfg, {}, Number(new URL(n.url).port));
		await pending;
		const again = new Uint8Array(4096);
		await a.read((1 << 20) + 40 * (128 << 10), [again]);
		assert.equal(again[0], 41);
		assert.equal(a.stats.reconnects, 1);
		await a.close();
		// Released at once: another guest takes it.
		const b = await NodeVolumeDisk.open(n.url, "disk", { holder: "tab b" });
		await b.close();
		probe.close();
	} finally {
		n.proc.kill();
	}
});

// macOS: install.sh writes /etc/exports; kwnode only checks it (and says so).
const sharedSkip = volSkip || (!darwin && ((!existsSync("/usr/sbin/exportfs") && "no NFS server") || (spawnSync("id", ["-u", "kwuser"]).status !== 0 && "no kwuser")));

test("volumes: a shared volume exported, its changes told on WATCH streams, batched", { skip: sharedSkip, timeout: 60_000 }, async () => {
	const vdir = mkdtempSync(join(tmpdir(), "kwnode-share-"));
	const n = await startNode(`name = "kwtest-share"\nvolumes = ["share=${vdir}:/srv/x"]\n`);
	try {
		const node = await KwNode.connect(n.url);
		await node.lease();
		const [v] = await node.volumes();
		assert.deepEqual([v!.mode, v!.export, v!.path], ["shared", vdir, "/srv/x"]);
		if (!darwin) assert.ok(spawnSync("exportfs", ["-v"], { encoding: "utf8" }).stdout.includes(vdir), "exported");
		const s = await node.openStream("watch", "share");
		const r = s.readable.getReader();
		const events: string[] = [];
		const read = (async () => {
			for (;;) {
				const c = await r.read();
				if (c.done) return;
				for (let o = 0; o < c.value.length;) {
					const len = c.value[o + 1]! | (c.value[o + 2]! << 8);
					events.push(`${String.fromCharCode(c.value[o]!)} ${new TextDecoder().decode(c.value.subarray(o + 3, o + 3 + len))}`);
					o += 3 + len;
				}
			}
		})();
		await new Promise((res) => setTimeout(res, 200));
		mkdirSync(join(vdir, "d"));
		await new Promise((res) => setTimeout(res, 100));
		for (let i = 0; i < 50; i++) writeFileSync(join(vdir, "d", "f"), `x${i}`);
		rmSync(join(vdir, "d", "f"));
		// inotify tells at once; FSEvents (macOS) when fseventsd gets to it.
		for (let t = 0; t < (darwin ? 5000 : 300) && !events.includes("D d/f"); t += 50) await new Promise((res) => setTimeout(res, 50));
		await new Promise((res) => setTimeout(res, 50));
		assert.ok(events.includes("C d"), events.join(", "));
		// 50 writes and the deletion in one batch: the deletion, once.
		assert.equal(events.filter((e) => e.endsWith("d/f")).length, 1, events.join(", "));
		assert.ok(events.includes("D d/f"), events.join(", "));
		s.close();
		await read;
		node.close();
	} finally {
		n.proc.kill();
		if (!darwin) {
			rmSync("/etc/exports.d/kwnode-kwtest-share.exports", { force: true });
			spawnSync("exportfs", ["-ra"]);
		}
	}
});
