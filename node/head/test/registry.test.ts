// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The registry over stand-in nodes whose programs the tests drive: output
// to clients and the ring, attach and replay, owners, supervision and its
// backoff, a lost node, persistence across a restart. Timings are scaled
// down (TIMING below).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KwHeadProgram, KwHeadStart } from "../../../js/core/kwhead.ts";
import { Registry, type Client, type Placer, type Timing } from "../registry.ts";
import { FakeNode } from "./fake-node.ts";

const TIMING: Timing = { backoffMs: 40, backoffMaxMs: 160, stableMs: 300, resumeMs: 30 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "kwhead-registry-"));
let files = 0;

/** A client that keeps what it gets. */
class TestClient implements Client {
	got: (string | Uint8Array)[] = [];
	buffered = 0;
	closed = false;
	send(m: string | Uint8Array): void {
		this.got.push(typeof m === "string" ? m : m.slice());
	}
	/** Its output for program `id`, as text. */
	output(id: number): string {
		return this.got.filter((m): m is Uint8Array => typeof m !== "string" && new DataView(m.buffer).getUint32(1, true) === id).map((m) => new TextDecoder().decode(m.subarray(5))).join("");
	}
	events(): Record<string, unknown>[] {
		return this.got.filter((m): m is string => typeof m === "string").map((m) => JSON.parse(m) as Record<string, unknown>);
	}
}

function setup(o: { ring?: number; path?: string; placer?: Placer; nodes?: FakeNode[] } = {}) {
	const nodes = o.nodes ?? [new FakeNode("a"), new FakeNode("b")];
	const logs: string[] = [];
	const path = o.path ?? join(dir, `state-${++files}.json`);
	// A supervised program goes to the first node that is up (pinned ones to theirs).
	const placer: Placer = o.placer ?? (async (spec, lost) => {
		if (lost) await nodes.find((n) => n.config.name === lost)?.recheck();
		const link = spec.node !== undefined ? nodes.find((n) => n.config.name === spec.node)! : nodes.find((n) => n.info.up);
		if (!link) throw new Error("no node is up");
		return { link };
	});
	const reg = new Registry(path, o.ring ?? 1 << 20, (m) => logs.push(m), placer, TIMING);
	reg.load();
	return { reg, nodes, logs, path };
}

const req = (o: Partial<KwHeadStart> = {}): KwHeadStart => ({ argv: ["prog"], env: {}, cwd: "/", ...o });
const state = (reg: Registry, id: number) => reg.list().find((p) => p.id === id)!;

test("output: to attached clients and the ring; exit event, wait", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req(), c, "t", true);
	const run = await a!.opened(1);
	assert.deepEqual((await run.request).argv, ["prog"]);
	run.out("hello ");
	run.out("world\n");
	const waited = reg.wait(p.id, c);
	run.exit(3);
	const end = await waited;
	assert.equal(end.state, "exited");
	assert.equal(end.code, 3);
	assert.equal(end.output, 12);
	assert.equal(c.output(p.id), "hello world\n");
	assert.equal(c.events().at(-1)!.event, "exit");
	reg.close();
});

test("attach: replay from an offset, the dropped bytes, an offset past the end; detach", async () => {
	const { reg, nodes: [a] } = setup({ ring: 16 });
	const owner = new TestClient();
	const p = await reg.start(a!, req({ detach: true }), owner, "t", false);
	const run = await a!.opened(1);
	run.out("0123456789");
	run.out("abcdefghijklmnopqrst");
	await sleep(5);
	const answers: Record<string, number>[] = [];
	const c = new TestClient();
	reg.attach(p.id, c, 0, (m) => answers.push(m as Record<string, number>));
	assert.equal(answers[0]!.from, 14);
	assert.equal(answers[0]!.dropped, 14, "the ring overflowed: 14 of 30 bytes gone");
	assert.equal(c.output(p.id), "efghijklmnopqrst");
	const d = new TestClient();
	reg.attach(p.id, d, 25, (m) => answers.push(m as Record<string, number>));
	assert.equal(d.output(p.id), "pqrst");
	// An offset past what it ever wrote: from its end, nothing dropped (not a negative count).
	const e = new TestClient();
	reg.attach(p.id, e, 1000, (m) => answers.push(m as Record<string, number>));
	assert.deepEqual([answers[2]!.from, answers[2]!.dropped], [30, 0]);
	run.out("live");
	await sleep(5);
	assert.equal(e.output(p.id), "live");
	reg.detach(p.id, e);
	run.out("more");
	await sleep(5);
	assert.equal(e.output(p.id), "live");
	assert.equal(d.output(p.id), "pqrstlivemore");
	run.exit(0);
	await reg.wait(p.id, c);
	// After its end: the kept output, then the exit at once.
	const late = new TestClient();
	reg.attach(p.id, late, 26, () => {});
	assert.equal(late.output(p.id), "qrstlivemore");
	assert.equal(late.events().at(-1)!.event, "exit");
	reg.close();
});

test("a client that does not read is detached", async () => {
	const { reg, nodes: [a] } = setup();
	const slow = new TestClient(), fast = new TestClient();
	const p = await reg.start(a!, req({ detach: true }), fast, "t", true);
	reg.attach(p.id, slow, 0, () => {});
	const run = await a!.opened(1);
	slow.buffered = 9 << 20;
	run.out("x");
	await sleep(5);
	assert.equal(slow.events().at(-1)!.event, "detached");
	assert.equal(state(reg, p.id).attached, 1);
	assert.equal(fast.output(p.id), "x");
	run.exit(0);
	reg.close();
});

test("owner: its going hangs the program up, also when its start completes after it went", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req(), c, "t", true);
	const run = await a!.opened(1);
	c.closed = true;
	reg.gone(c);
	await run.until(() => run.hungUp);
	run.killed(1);
	assert.equal((await reg.wait(p.id, new TestClient())).state, "killed");
	// The client goes while the stream opens (its start is in flight; gone() runs first).
	const late = new TestClient();
	const starting = reg.start(a!, req(), late, "t", true);
	late.closed = true;
	reg.gone(late);
	const q = await starting;
	const run2 = await a!.opened(2);
	await run2.until(() => run2.hungUp);
	run2.killed(1);
	assert.equal((await reg.wait(q.id, new TestClient())).state, "killed");
	reg.close();
});

test("a client's waits go with it", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient(), other = new TestClient();
	const p = await reg.start(a!, req({ detach: true }), c, "t", false);
	let resolved = 0;
	for (let i = 0; i < 3; i++) void reg.wait(p.id, c).then(() => resolved++);
	const kept = reg.wait(p.id, other);
	reg.gone(c);
	(await a!.opened(1)).exit(0);
	await kept;
	await sleep(5);
	assert.equal(resolved, 0, "the gone client's waits were dropped, not answered");
	reg.close();
});

test("supervision: on-failure backs off (doubling, capped), stops after status 0", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req({ restart: "on-failure" }), c, "t", true);
	assert.equal(p.detached, true);
	const at: number[] = [];
	for (let n = 1; n <= 5; n++) {
		const run = await a!.opened(n);
		at.push(performance.now());
		await run.until(() => run.eof);
		run.exit(7);
	}
	const gaps = at.slice(1).map((t, i) => t - at[i]!);
	// 40, 80, 160, 160 ms (the cap).
	for (const [i, want] of [40, 80, 160, 160].entries()) assert.ok(gaps[i]! >= want - 5 && gaps[i]! < want + 60, `gap ${i}: ${gaps[i]} ms, want ${want}`);
	assert.match(c.output(p.id), /\[kwhead\] program \d+: exited 7 on a; starting again in 0\.04 s/);
	const s = state(reg, p.id);
	assert.equal(s.restarts, 4);
	(await a!.opened(6)).exit(0);
	const end = await reg.wait(p.id, c);
	assert.equal(end.state, "exited");
	assert.equal(end.code, 0);
	assert.equal(end.restarts, 5);
	reg.close();
});

test("supervision: a stable run resets the backoff; always restarts after 0; a signal ends it", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req({ restart: "always" }), c, "t", false);
	(await a!.opened(1)).exit(0);
	const r2 = await a!.opened(2);
	r2.exit(0);
	const r3 = await a!.opened(3);
	await sleep(5);
	assert.equal(state(reg, p.id).retryAt, undefined);
	await sleep(TIMING.stableMs + 20);
	const t0 = performance.now();
	r3.exit(1);
	await a!.opened(4);
	await sleep(5);
	assert.ok(performance.now() - t0 < TIMING.backoffMs + 40, "after a stable run the wait is the first one again");
	reg.signal(p.id, 15);
	const r4 = a!.runs[3]!;
	await r4.until(() => r4.signals.length > 0);
	assert.deepEqual(r4.signals, [15]);
	r4.killed(15);
	const end = await reg.wait(p.id, c);
	assert.deepEqual([end.state, end.code], ["killed", 15]);
	await sleep(TIMING.backoffMaxMs);
	assert.equal(a!.runs.length, 4, "not started again");
	reg.close();
});

test("supervision: a hangup while it waits to start again ends it at once", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req({ restart: "always" }), c, "t", false);
	(await a!.opened(1)).exit(1);
	await sleep(5);
	assert.equal(state(reg, p.id).state, "restarting");
	reg.hangup(p.id);
	assert.deepEqual([state(reg, p.id).state, state(reg, p.id).code], ["killed", 1]);
	await sleep(TIMING.backoffMs * 2);
	assert.equal(a!.runs.length, 1);
	reg.close();
});

test("lost node: a supervised program runs again on another node; a pinned one waits for its node", async () => {
	const { reg, nodes: [a, b] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req({ restart: "on-failure" }), c, "t", true);
	const pinned = await reg.start(a!, req({ restart: "always", node: "a" }), c, "t", false);
	await a!.opened(2);
	a!.lose();
	const run = await b!.opened(1);
	assert.deepEqual((await run.request).argv, ["prog"]);
	assert.ok(a!.rechecks > 0, "the lost node was checked first");
	await sleep(5);
	const s = state(reg, p.id);
	assert.deepEqual([s.state, s.node, s.restarts], ["running", "b", 1]);
	assert.match(s.last!, /^lost \(the stream from kwnode a ended\) on a$/);
	// The pinned one fails to start on its node (down) and backs off until it is back.
	await sleep(TIMING.backoffMs * 2 + 20);
	const q = state(reg, pinned.id);
	assert.equal(q.state, "restarting");
	assert.match(q.last!, /^failed \(kwnode a is down \(lost\)\)/);
	a!.back();
	await a!.opened(3);
	await sleep(5);
	assert.deepEqual([state(reg, pinned.id).state, state(reg, pinned.id).node], ["running", "a"]);
	reg.close();
});

test("a program lost with its node, without a policy, is lost", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	const p = await reg.start(a!, req({ detach: true }), c, "t", false);
	await a!.opened(1);
	a!.lose();
	const end = await reg.wait(p.id, c);
	assert.equal(end.state, "lost");
	reg.close();
});

test("a run that fails to start forgets the node's lookup of its command and its cwd", async () => {
	const { reg, nodes: [a] } = setup();
	a!.lookups.set("/bin", "prog", { path: "/bin/prog", arch: "x86_64" });
	a!.made.add("/kw/x");
	const c = new TestClient();
	const p = await reg.start(a!, req({ cwd: "/kw/x", detach: true }), c, "t", false);
	(await a!.opened(1)).error("execvp prog: No such file or directory");
	assert.equal((await reg.wait(p.id, c)).state, "failed");
	assert.equal(a!.lookups.get("/bin", "prog"), undefined);
	assert.equal(a!.made.has("/kw/x"), false);
	// The sandbox's exec failing: status 127.
	a!.lookups.set("/bin", "prog", { path: "/bin/prog", arch: "x86_64" });
	const q = await reg.start(a!, req({ detach: true }), c, "t", false);
	(await a!.opened(2)).exit(127);
	await reg.wait(q.id, c);
	assert.equal(a!.lookups.get("/bin", "prog"), undefined);
	reg.close();
});

test("mkcwd: made once per node; a failure is the start's", async () => {
	const { reg, nodes: [a] } = setup();
	a!.handler = (run) => void run.request.then((r) => (r.argv[0] === "mkdir" ? (r.argv.at(-1) === "/kw/bad" ? run.exit(1) : run.exit(0)) : undefined));
	const c = new TestClient();
	await reg.start(a!, req({ cwd: "/kw/new", mkcwd: true, detach: true }), c, "t", false);
	await reg.start(a!, req({ cwd: "/kw/new", mkcwd: true, detach: true }), c, "t", false);
	assert.deepEqual(await Promise.all(a!.runs.map(async (r) => (await r.request).argv[0])), ["mkdir", "prog", "prog"]);
	assert.deepEqual((await a!.runs[0]!.request).argv, ["mkdir", "-p", "--", "/kw/new"]);
	await assert.rejects(reg.start(a!, req({ cwd: "/kw/bad", mkcwd: true }), c, "t", false), /cannot make \/kw\/bad on a \(mkdir exited 1\)/);
	assert.equal(a!.made.has("/kw/bad"), false);
	for (const r of a!.runs) r.exit(0);
	reg.close();
});

test("persistence: across a restart running programs are lost, supervised ones run again, ids go on", async () => {
	const first = setup();
	const [a] = first.nodes;
	const c = new TestClient();
	const done = await first.reg.start(a!, req({ argv: ["done"], detach: true }), c, "t", false);
	(await a!.opened(1)).out("kept?");
	a!.runs[0]!.exit(0);
	await first.reg.wait(done.id, c);
	const plain = await first.reg.start(a!, req({ argv: ["plain"], detach: true }), c, "t", false);
	const sup = await first.reg.start(a!, req({ argv: ["sup"], restart: "always", env: { A: "1" } }), c, "t", false);
	first.reg.close();
	// The new head: other nodes, the same file.
	const second = setup({ path: first.path });
	const [a2] = second.nodes;
	const before = second.reg.list();
	assert.deepEqual(before.map((p) => [p.id, p.state]), [[done.id, "exited"], [plain.id, "lost"], [sup.id, "restarting"]]);
	assert.equal(before[1]!.error, "kwhead restarted");
	assert.equal(before[0]!.output, 5, "the output's size is kept, not the output");
	const run = await a2!.opened(1);
	const r = await run.request;
	assert.deepEqual([r.argv, r.env], [["sup"], { A: "1" }]);
	await sleep(5);
	assert.deepEqual([state(second.reg, sup.id).state, state(second.reg, sup.id).restarts], ["running", 1]);
	const next = await second.reg.start(a2!, req({ detach: true }), c, "t", false);
	assert.equal(next.id, sup.id + 1);
	second.reg.close();
	assert.ok(second.logs.some((l) => /3 programs, 1 that were running lost, 1 supervised starting again/.test(l)));
});

test("persistence: a head killed before its save hands out no id twice", async () => {
	const first = setup();
	const [a] = first.nodes;
	const c = new TestClient();
	const ids = [];
	for (let i = 0; i < 3; i++) ids.push((await first.reg.start(a!, req({ detach: true }), c, "t", false)).id);
	// kill -9: no close(), no pending save written; the file is what was on disk.
	const second = setup({ path: first.path });
	const next = await second.reg.start(second.nodes[0]!, req({ detach: true }), c, "t", false);
	assert.ok(!ids.includes(next.id), `id ${next.id} was handed out before the crash (${ids})`);
	second.reg.close();
	first.reg.close();
});

test("persistence: a corrupt registry file does not stop the head", () => {
	const path = join(dir, "corrupt.json");
	writeFileSync(path, `{"version":1,"next":7,"progr`);
	const { reg, logs } = setup({ path });
	assert.deepEqual(reg.list(), []);
	assert.ok(logs.some((l) => /unusable/.test(l)));
	assert.ok(readdirSync(dir).some((f) => f.startsWith("corrupt.json.corrupt-")));
	reg.close();
});

test("stdin: from attached clients while it is open; EOF closes it", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient(), other = new TestClient();
	const p: KwHeadProgram = await reg.start(a!, req(), c, "t", true);
	const run = await a!.opened(1);
	reg.stdin(p.id, c, new TextEncoder().encode("in"));
	reg.stdin(p.id, other, new TextEncoder().encode("not attached"));
	reg.stdin(p.id, c, null);
	reg.stdin(p.id, c, new TextEncoder().encode("after EOF"));
	await run.until(() => run.eof);
	assert.deepEqual(run.stdin.map((b) => new TextDecoder().decode(b)), ["in"]);
	assert.equal(state(reg, p.id).stdin, false);
	run.exit(0);
	reg.close();
});

test("requests on programs: unknown ids, ended programs, bad arguments", async () => {
	const { reg, nodes: [a] } = setup();
	const c = new TestClient();
	assert.throws(() => reg.signal(99, 15), /no program 99/);
	const p = await reg.start(a!, req({ detach: true }), c, "t", false);
	assert.throws(() => reg.signal(p.id, 0), /signo: 1 to 64/);
	assert.throws(() => reg.resize(p.id, 80, 70000), /cols and rows: 1 to 65535/);
	(await a!.opened(1)).exit(0);
	await reg.wait(p.id, c);
	assert.throws(() => reg.hangup(p.id), /is not running \(exited\)/);
	reg.close();
});
