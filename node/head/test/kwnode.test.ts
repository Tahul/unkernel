// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A head over two real kwnodes with exec (node/README.md, Remote
// execution) on loopback: placement with real lookups and probes, a
// program's output, a node killed under a supervised program (it runs
// again on the other), a node stopped (SIGSTOP: down after its late
// polls). Needs a kwnode build (KW_ZIG_OUT, default zig-out), root,
// bubblewrap, the user kwuser and /kw, as test/kwnode.test.ts's EXEC test.
//
//   zig build && node --test node/head/test/kwnode.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KwHead, type KwHeadProgram } from "../../../js/core/kwhead.ts";
import { createHead } from "../head.ts";
import { NodeLink, type Liveness } from "../nodes.ts";
import { DEFAULT_WEIGHTS } from "../place.ts";
import type { Timing } from "../registry.ts";

const kwnodeBin = join(resolve(process.env.KW_ZIG_OUT ?? "zig-out"), "bin", "kwnode");
const skip = (!existsSync(kwnodeBin) && `no ${kwnodeBin}`) || (process.getuid?.() !== 0 && "not root") || (!existsSync("/usr/bin/bwrap") && "no bubblewrap") ||
	(!existsSync("/kw") && "no /kw") || (spawnSync("id", ["-u", "kwuser"]).status !== 0 && "no kwuser");
const dir = mkdtempSync(join(tmpdir(), "kwhead-kwnode-"));
const TOKEN = "kwhead-test-token-0123";
const LIVE: Liveness = { pollMs: 300, latePolls: 3 };
const TIMING: Timing = { backoffMs: 100, backoffMaxMs: 400, stableMs: 1000, resumeMs: 100 };
const env = { PATH: "/usr/bin:/bin" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const port = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	return port;
}

async function kwnode(): Promise<{ proc: ChildProcess; url: string }> {
	const port = await freePort();
	const cfg = join(dir, `node-${port}.toml`);
	writeFileSync(cfg, `cores = 1\nram = "256M"\nlisten = "127.0.0.1:${port}"\ntoken = "${TOKEN}"\nexec = true\n`);
	const proc = spawn(kwnodeBin, ["--config", cfg], { stdio: ["ignore", "ignore", "pipe"] });
	let log = "";
	proc.stderr!.on("data", (b: Buffer) => (log += b.toString()));
	const deadline = Date.now() + 10000;
	while (!log.includes("listening on")) {
		if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`kwnode did not start:\n${log}`);
		await sleep(20);
	}
	return { proc, url: `ws://127.0.0.1:${port}/#token=${TOKEN}` };
}

async function until(ok: () => boolean | Promise<boolean>, ms: number): Promise<number> {
	const t0 = performance.now();
	while (!(await ok())) {
		if (performance.now() - t0 > ms) throw new Error(`not within ${ms} ms`);
		await sleep(20);
	}
	return performance.now() - t0;
}

test("a head over two kwnodes: placement, output, a node killed, a node stopped", { skip, timeout: 60_000 }, async () => {
	const nodes = [await kwnode(), await kwnode()];
	const logs: string[] = [];
	const links = nodes.map((n, i) => new NodeLink({ name: `n${i}`, url: n.url, clientUrl: n.url, labels: {} }, (m) => logs.push(m), LIVE));
	for (const l of links) l.start();
	const head = createHead({ name: "t", token: TOKEN, allowOrigins: [], state: join(dir, "state.json"), ring: 1 << 20, weights: DEFAULT_WEIGHTS }, links, (m) => logs.push(m), TIMING);
	const { port } = await head.listen(0, "127.0.0.1");
	const k = await KwHead.connect(`ws://127.0.0.1:${port}/#token=${TOKEN}`, { client: "test" });
	try {
		await until(() => links.every((l) => l.info.up && l.info.load), 10_000);
		// A program, placed, its output and status.
		let out = "";
		let done!: (p: KwHeadProgram | Error) => void;
		const ended = new Promise<KwHeadProgram | Error>((r) => (done = r));
		const r = await k.start({ argv: ["sh", "-c", "echo $((6 * 7)); exit 5"], env, cwd: "/kw" }, { output: (_, d) => void (out += new TextDecoder().decode(d)), done });
		assert.ok(r.placement!.node);
		assert.match(r.placement!.candidates.find((c) => c.node === r.placement!.node)!.note!, /\/sh \(/);
		const end = (await ended) as KwHeadProgram;
		assert.deepEqual([end.state, end.code, out], ["exited", 5, "42\n"]);
		// A supervised program whose node is killed runs again on the other.
		const sup = await k.start({ argv: ["sleep", "600"], env, cwd: "/kw", restart: "always" });
		const first = sup.program!.node;
		const victim = nodes[links.findIndex((l) => l.config.name === first)]!;
		victim.proc.kill("SIGKILL");
		const ms = await until(async () => {
			const p = (await k.ps()).find((p) => p.id === sup.program!.id)!;
			return p.state === "running" && p.node !== first;
		}, 10_000);
		assert.ok(ms < 3000, `running again elsewhere ${Math.round(ms)} ms after its node died`);
		// The other node stopped (hung): down after its late polls.
		const other = links.find((l) => l.config.name !== first)!;
		const survivor = nodes[links.indexOf(other)]!;
		survivor.proc.kill("SIGSTOP");
		const down = await until(() => !other.info.up, 10_000);
		survivor.proc.kill("SIGCONT");
		assert.ok(down >= LIVE.pollMs * (LIVE.latePolls - 1) && down < LIVE.pollMs * (LIVE.latePolls + 3), `down ${Math.round(down)} ms after it stopped`);
		await until(() => other.info.up, 10_000);
		await k.hangup(sup.program!.id).catch(() => {});
	} finally {
		k.close();
		await head.close();
		for (const l of links) l.stop();
		for (const n of nodes) n.proc.kill("SIGKILL");
	}
});
