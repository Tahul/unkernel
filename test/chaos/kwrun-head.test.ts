// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest's kwrun through a head when its program ends without a status
// (its node went: "lost"): kwrun says why on stderr and exits 255, as
// status() means to. Found by node/bench/chaos.mjs (a kwnode killed under
// a kwrun: "kwrun: Invalid state: WritableStream is locked", status 1).
// A stand-in head: start() and attach() answer, then end the program lost.
//
//   node --test test/chaos/kwrun-head.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import type { HostCommandContext } from "../../js/core/commands.ts";
import type { KwHead, KwHeadIo, KwHeadProgram } from "../../js/core/kwhead.ts";
import { kwrunHeadCommand } from "../../js/core/kwnode/commands/kwrun-head.ts";

const lost: KwHeadProgram = {
	id: 7, node: "n1", argv: ["sleep", "60"], cwd: "/kw", tty: false, client: "t", started: 0, ended: 1,
	state: "lost", error: "the stream from kwnode n1 ended", detached: false, attached: 0, stdin: false, output: 0, restarts: 0, run: 0,
};

/** A head whose program ends lost right after start() (or attach()) answers. */
function fakeHead(): KwHead {
	const end = (io: KwHeadIo) => setTimeout(() => io.done(lost), 10);
	return {
		closed: false,
		buffered: 0,
		start: async (_req: unknown, io?: KwHeadIo) => {
			if (io) end(io);
			return { program: { ...lost, state: "running" } };
		},
		attach: async (_id: number, io: KwHeadIo) => {
			end(io);
			return { program: { ...lost, state: "running", stdin: false }, from: 0, dropped: 0 };
		},
		hangup: async () => {},
		detach: async () => {},
		stdin: () => {},
		eof: () => {},
	} as unknown as KwHead;
}

function context(args: string[]): { c: HostCommandContext; stderr: () => string } {
	let err = "";
	const sink = (on: (s: string) => void) => new WritableStream<Uint8Array | string>({ write: (d) => on(typeof d === "string" ? d : new TextDecoder().decode(d)) });
	const c = {
		name: "kwrun", args, env: { USER: "root" }, cwd: "/root", pid: 1, uid: 0, gid: 0,
		isTTY: { stdin: false, stdout: false, stderr: false }, cols: 0, rows: 0,
		stdin: new ReadableStream<Uint8Array>({ start: (ctl) => ctl.close() }),
		stdout: sink(() => {}), stderr: sink((s) => (err += s)),
		signal: new AbortController().signal,
	} as unknown as HostCommandContext;
	return { c, stderr: () => err };
}

const link = { name: "h", nodes: [], connection: async () => fakeHead(), close() {} };
const guest = { spawn: async () => { throw new Error("no"); }, rtt: async () => ({}) };

for (const args of [["-n", "--on", "n1", "sleep", "60"], ["--attach", "7"]]) {
	test(`kwrun ${args.join(" ")}: a lost program is told, status 255`, async () => {
		const { c, stderr } = context(args);
		const r = await kwrunHeadCommand(link, guest)(c);
		assert.equal(r, 255);
		assert.match(stderr(), /kwrun: program 7 lost: the stream from kwnode n1 ended/);
	});
}
