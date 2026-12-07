// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A client's request fields, checked at the head's boundary: each parser
// takes the decoded JSON value and returns the typed value or throws an
// Error whose message is the answer's `error`.

import type { KwHeadPlace, KwHeadStart } from "../../js/core/kwhead.ts";

export function strings(v: unknown, what: string): string[] {
	if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === "string")) throw new Error(`${what}: a non-empty array of strings`);
	return v as string[];
}

export function env(v: unknown): Record<string, string> {
	if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.values(v).every((x) => typeof x === "string")) throw new Error("env: strings by name");
	return v as Record<string, string>;
}

export function cwd(v: unknown): string {
	if (typeof v !== "string" || !v.startsWith("/")) throw new Error("cwd: an absolute path");
	return v;
}

const int = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** An output offset (attach's `since`). */
export function offset(v: unknown): number {
	if (v === undefined) return 0;
	if (!int(v, 0, Number.MAX_SAFE_INTEGER)) throw new Error("since: an output offset");
	return v as number;
}

export function placeRequest(v: unknown): KwHeadPlace {
	if (v === undefined) return {};
	if (typeof v !== "object" || v === null) throw new Error("place: an object");
	const p = v as Record<string, unknown>;
	const byName = <T>(x: unknown, type: string, what: string) => {
		if (x !== undefined && (typeof x !== "object" || x === null || !Object.values(x).every((y) => typeof y === type))) throw new Error(`place.${what}: ${type}s by name`);
		return x as Record<string, T> | undefined;
	};
	const labels = byName<string>(p.labels, "string", "labels"), clientRtt = byName<number>(p.clientRtt, "number", "clientRtt");
	if (p.cores !== undefined && !int(p.cores, 1, 4096)) throw new Error("place.cores: 1 to 4096");
	return {
		...(p.gpu === true ? { gpu: true } : {}), ...(p.io === true ? { io: true } : {}), ...(p.cores !== undefined ? { cores: p.cores as number } : {}),
		...(labels ? { labels } : {}), ...(clientRtt ? { clientRtt } : {}),
	};
}

export function startRequest(m: Record<string, unknown>): KwHeadStart {
	const argv = strings(m.argv, "argv");
	if (m.node !== undefined && typeof m.node !== "string") throw new Error("node: a name");
	if (m.restart !== undefined && m.restart !== "on-failure" && m.restart !== "always") throw new Error("restart: on-failure or always");
	const dim = (v: unknown, what: string) => {
		if (v !== undefined && !int(v, 1, 0xffff)) throw new Error(`${what}: 1 to 65535`);
		return v as number | undefined;
	};
	return {
		argv, env: env(m.env), cwd: cwd(m.cwd), node: m.node as string | undefined,
		mkcwd: m.mkcwd === true, tty: m.tty === true, cols: dim(m.cols, "cols"), rows: dim(m.rows, "rows"), detach: m.detach === true,
		stdin: typeof m.stdin === "boolean" ? m.stdin : undefined, place: placeRequest(m.place),
		...(m.restart ? { restart: m.restart as KwHeadStart["restart"] } : {}),
	};
}
