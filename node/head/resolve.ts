// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Where a node finds a command, and what it is: a short shell script on
// an EXEC stream finds it as execvp would (a path, else in PATH; no
// builtins) and prints its first 20 bytes, an ELF header's machine or a
// script. Lookups of a name are kept per node (Lookups): 60 s when found,
// 5 s when not (a program installed since is found soon); a path is looked
// up each time. Placements at once of a name share its lookup in flight (a
// burst of N cost N lookups per node before). The node drops its Lookups when it connects again, and the
// registry forgets a command whose run failed to start.

import { execRun } from "./exec.ts";
import type { HeadNode } from "./nodes.ts";

/** Where a node finds a command: its path and what it is (an ELF's architecture, or "script"). */
export interface Found {
	path: string;
	arch: string;
}

/** ELF e_machine values. */
const MACHINES: Record<number, string> = { 3: "i386", 40: "arm", 62: "x86_64", 183: "aarch64", 243: "riscv64" };
const FOUND_MS = 60_000, MISSING_MS = 5000;
/** Lookups kept per node; the oldest go first. */
const MAX_LOOKUPS = 1024;
const RESOLVE_MS = 5000;
/** $1 as execvp finds it, and its first 20 bytes. */
const RESOLVE = `case $1 in */*) p=$1 ;; *) p= IFS=:; for d in $PATH; do [ -f "$d/$1" ] && [ -x "$d/$1" ] && { p=$d/$1; break; }; done ;; esac
[ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ] || exit 127
echo "$p"; od -An -tx1 -N20 < "$p"`;

/** A node's kept lookups of command names, by PATH. */
export class Lookups {
	#map = new Map<string, { until: number; found: Found | null }>();
	#inflight = new Map<string, Promise<Found | null>>();

	/** The lookup of `cmd` under `path` in progress, if any. */
	inflight(path: string, cmd: string): Promise<Found | null> | undefined {
		return this.#inflight.get(`${path}\0${cmd}`);
	}

	/** `p` is the lookup of `cmd` under `path` until it settles. */
	track(path: string, cmd: string, p: Promise<Found | null>): Promise<Found | null> {
		const key = `${path}\0${cmd}`;
		this.#inflight.set(key, p);
		const done = () => {
			if (this.#inflight.get(key) === p) this.#inflight.delete(key);
		};
		p.then(done, done);
		return p;
	}

	get(path: string, cmd: string): Found | null | undefined {
		const key = `${path}\0${cmd}`;
		const hit = this.#map.get(key);
		if (hit && Date.now() < hit.until) return hit.found;
		if (hit) this.#map.delete(key);
		return undefined;
	}

	set(path: string, cmd: string, found: Found | null): void {
		const key = `${path}\0${cmd}`;
		this.#map.delete(key);
		this.#map.set(key, { until: Date.now() + (found ? FOUND_MS : MISSING_MS), found });
		if (this.#map.size > MAX_LOOKUPS) this.#map.delete(this.#map.keys().next().value!);
	}

	/** Forgets `cmd` under every PATH. */
	forget(cmd: string): void {
		for (const key of this.#map.keys()) if (key.endsWith(`\0${cmd}`)) this.#map.delete(key);
	}

	clear(): void {
		this.#map.clear();
	}

	get size(): number {
		return this.#map.size;
	}
}

/** The architecture of a file that starts with `b` (its first 20 bytes). */
export function fileArch(b: number[]): string {
	const elf = b.length >= 20 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46;
	if (!elf) return "script";
	const m = b[18]! | b[19]! << 8;
	return MACHINES[m] ?? `ELF machine ${m}`;
}

/** Where `link` finds `cmd` with `path` as PATH (a relative path from `cwd` when that is in /kw), or null. */
export async function resolve(link: HeadNode, cmd: string, cwd: string, path: string): Promise<Found | null> {
	const named = !cmd.includes("/");
	if (!named) return lookup(link, cmd, cwd, path);
	const hit = link.lookups.get(path, cmd);
	if (hit !== undefined) return hit;
	return link.lookups.inflight(path, cmd) ?? link.lookups.track(path, cmd, lookup(link, cmd, cwd, path));
}

async function lookup(link: HeadNode, cmd: string, cwd: string, path: string): Promise<Found | null> {
	const named = !cmd.includes("/");
	const inKw = cwd === "/kw" || cwd.startsWith("/kw/");
	const r = await execRun((request) => link.exec(request), { argv: ["sh", "-c", RESOLVE, "kwplace", cmd], env: { PATH: path }, cwd: !named && !cmd.startsWith("/") && inKw ? cwd : "/" }, RESOLVE_MS);
	if (r.error) throw new Error(r.error);
	let found: Found | null = null;
	if (r.code === 0) {
		const [p, ...hex] = r.stdout.trim().split("\n");
		found = { path: p!, arch: fileArch(hex.join(" ").trim().split(/\s+/).map((x) => parseInt(x, 16))) };
	} else if (r.code !== 127) throw new Error(`resolving exited ${r.code}`);
	if (named) link.lookups.set(path, cmd, found);
	return found;
}
