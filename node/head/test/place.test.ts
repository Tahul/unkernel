// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The placement over stand-in nodes whose lookups run on this machine,
// against made-up ELF files in a directory of their own as PATH.

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEIGHTS, place } from "../place.ts";
import { FakeNode, localExec, measured } from "./fake-node.ts";

const bin = mkdtempSync(join(tmpdir(), "kwhead-place-"));
const elf = (name: string, machine: number) => {
	const b = new Uint8Array(64);
	b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
	b[18] = machine;
	writeFileSync(join(bin, name), b);
	chmodSync(join(bin, name), 0o755);
};
elf("amd", 62);
elf("arm", 183);
writeFileSync(join(bin, "script"), "#!/bin/sh\n");
chmodSync(join(bin, "script"), 0o755);
const env = { PATH: `${bin}:/usr/bin:/bin` };
const node = (name: string, o: ConstructorParameters<typeof FakeNode>[1] = {}) => new FakeNode(name, { handler: (r) => void localExec(r), ...o });

test("place: hard constraints, each node's reason", async () => {
	const down = node("down");
	down.lose();
	const noexec = node("noexec", { info: { exec: false } });
	const arm = node("arm64", { arch: "aarch64", labels: { site: "lan" } });
	const amd = node("amd64", { labels: { site: "lan" } });
	const links = [down, noexec, arm, amd];
	const p = await place(links, ["amd"], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(p.node, "amd64");
	const note = (n: string) => p.candidates.find((c) => c.node === n)!.note;
	assert.match(note("down"), /^down: lost/);
	assert.equal(note("noexec"), "does not run programs");
	assert.match(note("arm64"), /amd is x86_64$/);
	assert.match((await place(links, ["amd"], "/", env, { labels: { site: "wan" } }, DEFAULT_WEIGHTS)).candidates.find((c) => c.node === "amd64")!.note, /label site is not wan/);
	assert.equal((await place(links, ["amd"], "/", env, { gpu: true }, DEFAULT_WEIGHTS)).node, undefined, "no node gives its programs a GPU");
	const missing = await place(links, ["no-such-cmd"], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(missing.node, undefined);
	assert.equal(missing.candidates.find((c) => c.node === "amd64")!.note, "no no-such-cmd there");
	// A script runs anywhere; an aarch64 program on the aarch64 node, or in the guest when none runs it.
	assert.equal((await place([amd], ["script"], "/", env, {}, DEFAULT_WEIGHTS)).node, "amd64");
	assert.equal((await place([arm], ["arm"], "/", env, {}, DEFAULT_WEIGHTS)).node, "arm64");
	assert.deepEqual((await place([amd], ["arm"], "/", env, {}, DEFAULT_WEIGHTS)).local, join(bin, "arm"));
});

test("place: scores free CPUs, the GPU kept free, the distance", async () => {
	const busy = node("busy"), idle = node("idle"), gpu = node("gpu", { info: { execGpu: true } });
	measured(busy, 7);
	measured(idle, 1);
	measured(gpu, 1);
	busy.info.rttMs = idle.info.rttMs = gpu.info.rttMs = 1;
	const p = await place([busy, idle, gpu], ["amd"], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(p.node, "idle");
	const c = Object.fromEntries(p.candidates.map((c) => [c.node, c]));
	assert.equal(c.idle!.terms!.cpu, 75, "6 of 8 idle after its core");
	assert.equal(c.busy!.terms!.cpu, 0);
	assert.equal(c.gpu!.terms!.gpu, -10, "a GPU node costs a program that needs none");
	assert.equal((await place([busy, idle, gpu], ["amd"], "/", env, { gpu: true }, DEFAULT_WEIGHTS)).node, "gpu");
	assert.equal((await place([busy, idle], ["amd"], "/", env, { clientRtt: { busy: 0, idle: 200 } }, DEFAULT_WEIGHTS)).node, "busy", "the client's distance counts");
});

test("place: a name's lookup is kept, a path is looked up each time", async () => {
	const a = node("a");
	await place([a], ["amd"], "/", env, {}, DEFAULT_WEIGHTS);
	await place([a], ["amd"], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(a.runs.length, 1);
	await place([a], [join(bin, "amd")], "/", env, {}, DEFAULT_WEIGHTS);
	await place([a], [join(bin, "amd")], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(a.runs.length, 3);
});

test("place: starts placed at once spread over equal nodes (reservations)", async () => {
	const a = node("a"), b = node("b");
	measured(a, 0, 4);
	measured(b, 0, 4);
	const ps = await Promise.all([1, 2, 3, 4].map(() => place([a, b], ["amd"], "/", env, { cores: 2 }, DEFAULT_WEIGHTS, true)));
	const on = ps.map((p) => p.node).sort();
	assert.deepEqual(on, ["a", "a", "b", "b"]);
	assert.equal(a.reserved.cores, 4);
	// A placement that only asks reserves nothing.
	await place([a, b], ["amd"], "/", env, {}, DEFAULT_WEIGHTS);
	assert.equal(a.reserved.cores + b.reserved.cores, 8);
});

test("place: a burst of placements of one command shares its lookup on each node", async () => {
	const amd = node("amd64");
	const ps = await Promise.all(Array.from({ length: 20 }, () => place([amd], ["amd"], "/", env, {}, DEFAULT_WEIGHTS)));
	assert.ok(ps.every((p) => p.node === "amd64"));
	assert.equal(amd.runs.length, 1, "one lookup for the 20");
});
