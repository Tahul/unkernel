#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwnode's nvidia-smi relay (gpu_smi, node/PROTOCOL.md, GPU streams): runs
// this machine's nvidia-smi for a guest's `nvidia-smi` host command
// (js/core/kwnode-host.ts), read-only: as an unprivileged user, and only
// with the flags and subcommands that query.
//
//   node node/smi-relay.mjs [--port 10212] [--user nobody] [--bin nvidia-smi]
//
// On each connection the client sends `u32 argc`, then each argument as
// `u32 length, bytes` (UTF-8, little-endian). The relay answers frames of
// `u8 type, u32 length, data`: 1 stdout, 2 stderr, 3 the exit status (an
// i32). A refused argument is a stderr frame and status 2. The client's
// half-close (its EOF) kills the run (a guest's Ctrl-C on `-l 1`).

import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { constants } from "node:os";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : dflt;
};
const port = Number(opt("--port", "10212"));
const user = opt("--user", "nobody");
const bin = opt("--bin", "nvidia-smi");
const uid = Number(execFileSync("id", ["-u", user], { encoding: "utf8" }).trim());
const gid = Number(execFileSync("id", ["-g", user], { encoding: "utf8" }).trim());

// Flags that only query, with whether they take a value as the next argument
// (a value may also follow "="). Anything else is refused: the setters (-pm,
// -pl, -ac, -rac, -lgc, -r, -e, -c, -mig, ...) and -f (a file on this machine).
const FLAGS = new Map([
	["-h", false], ["--help", false], ["--version", false],
	["-L", false], ["--list-gpus", false], ["-B", false], ["--list-excluded-gpus", false],
	["-q", false], ["--query", false], ["-u", false], ["--unit", false],
	["-x", false], ["--xml-format", false], ["--dtd", false],
	["-i", true], ["--id", true], ["-d", true], ["--display", true],
	["-l", true], ["--loop", true], ["-lms", true], ["--loop-ms", true],
	["--query-gpu", true], ["--query-supported-clocks", true], ["--query-compute-apps", true],
	["--query-accounted-apps", true], ["--query-retired-pages", true], ["--query-remapped-rows", true],
	["--format", true],
]);
// Subcommands that only report, with their flags (all take a value but -m and -h).
const SUBCOMMANDS = new Map([
	["dmon", new Map([["-i", true], ["-d", true], ["-c", true], ["-s", true], ["-o", true], ["-h", false]])],
	["pmon", new Map([["-i", true], ["-d", true], ["-c", true], ["-s", true], ["-o", true], ["-h", false]])],
	["topo", new Map([["-m", false], ["-mp", false], ["-h", false]])],
]);

/** Why `args` are refused, or null. */
function refused(args) {
	let flags = FLAGS;
	let i = 0;
	if (args.length && SUBCOMMANDS.has(args[0])) {
		flags = SUBCOMMANDS.get(args[0]);
		i = 1;
	}
	for (; i < args.length; i++) {
		const a = args[i];
		const name = a.startsWith("--") && a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
		if (!flags.has(name)) return `nvidia-smi: ${a}: not allowed through kwnode (read-only queries only)`;
		if (flags.get(name) && name === a) {
			if (i + 1 >= args.length) return `nvidia-smi: ${a} needs a value`;
			i++;
		}
	}
	return null;
}

function frame(type, data) {
	const b = Buffer.alloc(5 + data.length);
	b[0] = type;
	b.writeUInt32LE(data.length, 1);
	data.copy(b, 5);
	return b;
}

const exitFrame = (code) => {
	const d = Buffer.alloc(4);
	d.writeInt32LE(code);
	return frame(3, d);
};

net.createServer((sock) => {
	let buf = Buffer.alloc(0);
	let child = null;
	let done = false;
	const finish = (code) => {
		if (done) return;
		done = true;
		sock.end(exitFrame(code));
	};
	sock.on("error", () => child?.kill("SIGKILL"));
	sock.on("end", () => {
		// The client's half-close: before the arguments, nothing to run; after, stop the run.
		if (child) child.kill("SIGTERM");
		else finish(2);
	});
	sock.on("data", (d) => {
		if (child || done) return;
		buf = Buffer.concat([buf, d]);
		if (buf.length < 4) return;
		const argc = buf.readUInt32LE(0);
		if (argc > 256) return finish(2);
		const args = [];
		let o = 4;
		for (let k = 0; k < argc; k++) {
			if (buf.length < o + 4) return;
			const n = buf.readUInt32LE(o);
			if (n > 4096) return finish(2);
			if (buf.length < o + 4 + n) return;
			args.push(buf.subarray(o + 4, o + 4 + n).toString("utf8"));
			o += 4 + n;
		}
		const why = refused(args);
		if (why) {
			sock.write(frame(2, Buffer.from(`${why}\n`)));
			return finish(2);
		}
		child = spawn(bin, args, { uid, gid, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (b) => sock.write(frame(1, b)));
		child.stderr.on("data", (b) => sock.write(frame(2, b)));
		child.on("error", (e) => {
			sock.write(frame(2, Buffer.from(`nvidia-smi: ${e.message}\n`)));
			finish(127);
		});
		child.on("close", (code, signal) => finish(code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1)));
	});
}).listen(port, "127.0.0.1", () => console.error(`smi-relay: listening on tcp:127.0.0.1:${port} (${bin} as ${user})`));
