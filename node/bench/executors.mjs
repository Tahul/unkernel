// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwnode's executor candidates on the kwemu benchmark guests (guest MIPS):
// the native kwemu (no JIT, kwnode's executor today), kwemu's wasm build
// with its JIT on V8 (this Node, test/kwemu-jit-host.mjs) and on Wasmtime
// (zig-out/bin/kwemu-wasmtime, built with -Dwasmtime=DIR).
// usage: node node/bench/executors.mjs [zig-out prefix] [--reps N]
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createJitHost } from "../../test/kwemu-jit-host.mjs";

const argv = process.argv.slice(2);
const prefix = resolve(argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--reps") ?? "zig-out");
const reps = Number(argv[argv.indexOf("--reps") + 1] || 3);
const guestDir = join(prefix, "guest", "a64");
const jitWasm = join(prefix, "bin", "kwemu-harness-jit.wasm");
const wasmtime = join(prefix, "bin", "kwemu-wasmtime");
const jitModule = await WebAssembly.compile(await readFile(jitWasm));
const dec = new TextDecoder();

const cases = [
  { name: "sieve+fib", guest: "bench", args: ["2000000", "3", "27"] },
  { name: "mem", guest: "kbench", args: ["mem"] },
  { name: "fib", guest: "kbench", args: ["fib"] },
  { name: "fp", guest: "kbench", args: ["fp"] },
  { name: "sha", guest: "kbench", args: ["sha"] },
  { name: "interp", guest: "kbench", args: ["interp"] },
];

const mips = (err) => Number(/MIPS=([\d.]+)/.exec(err)?.[1] ?? NaN);

function native(elf, args) {
  const p = spawnSync(join(prefix, "bin", "kwemu-harness"), ["--stats", elf, ...args], { encoding: "utf8" });
  return { out: p.stdout, mips: mips(p.stderr) };
}

async function v8(elf, args) {
  let out = "", err = "", mem;
  const jit = createJitHost({});
  const inst = await WebAssembly.instantiate(jitModule, {
    env: {
      host_write: (fd, ptr, len) => {
        const s = dec.decode(new Uint8Array(mem.buffer, Number(ptr), Number(len)));
        if (fd === 2) err += s; else out += s;
      },
      host_now_ns: () => Number(process.hrtime.bigint()),
    },
    unkernel: jit.imports,
  });
  const ex = inst.exports;
  mem = ex.memory;
  jit.attach(ex);
  const image = await readFile(elf);
  const argBytes = new TextEncoder().encode([elf, ...args].join("\0") + "\0");
  const ptr = Number(ex.kwh_buf(BigInt(image.length + argBytes.length)));
  new Uint8Array(mem.buffer, ptr, image.length).set(image);
  new Uint8Array(mem.buffer, ptr + image.length, argBytes.length).set(argBytes);
  ex.kwh_run(BigInt(image.length), BigInt(argBytes.length), 1);
  return { out, mips: mips(err) };
}

function wt(elf, args) {
  const p = spawnSync(wasmtime, ["--stats", jitWasm, elf, ...args], { encoding: "utf8" });
  return { out: p.stdout, mips: mips(p.stderr) };
}

const modes = [["native (no JIT)", native], ["V8 JIT", v8]];
if (existsSync(wasmtime)) modes.push(["Wasmtime JIT", wt]);
console.log(`| benchmark | ${modes.map(([m]) => m).join(" | ")} | outputs |`);
console.log(`| --- | ${modes.map(() => "---:").join(" | ")} | --- |`);
for (const c of cases) {
  const elf = join(guestDir, `${c.guest}.elf`);
  const cols = [];
  const outs = new Set();
  for (const [, run] of modes) {
    const xs = [];
    for (let i = 0; i < reps; i++) {
      const r = await run(elf, c.args);
      xs.push(r.mips);
      outs.add(r.out.replaceAll(elf, "GUEST"));
    }
    xs.sort((a, b) => a - b);
    cols.push(xs[xs.length >> 1].toFixed(0));
  }
  console.log(`| ${c.name} | ${cols.join(" | ")} | ${outs.size === 1 ? "same" : "DIFFER"} |`);
}
