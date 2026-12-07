// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead.toml: a TOML subset (keys with strings, numbers, booleans and
// arrays of strings; [[node]] tables, a [place] table), as
// node/head/README.md shows.

import { dirname, join } from "node:path";
import type { NodeConfig } from "./nodes.ts";
import { DEFAULT_WEIGHTS, type Weights } from "./place.ts";

export interface HeadConfig {
	name: string;
	listen: { host: string; port: number };
	token: string;
	allowOrigins: string[];
	/** The registry's file. */
	state: string;
	/** Output kept per program, bytes. */
	ring: number;
	nodes: NodeConfig[];
	weights: Weights;
}

type Value = string | number | boolean | string[];

export function parseConfig(text: string, path: string): HeadConfig {
	const top: Record<string, Value> = {};
	const tables: Record<string, Value>[] = [];
	const place: Record<string, Value> = {};
	let at = top;
	for (const [i, raw] of text.split("\n").entries()) {
		const line = stripComment(raw).trim();
		if (!line) continue;
		const where = `${path}:${i + 1}`;
		if (line === "[[node]]") {
			tables.push(at = {});
			continue;
		}
		if (line === "[place]") {
			at = place;
			continue;
		}
		const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
		if (!m) throw new Error(`${where}: not key = value, [[node]] or [place]`);
		at[m[1]!] = value(m[2]!, where);
	}
	const str = (o: Record<string, Value>, k: string, def?: string): string => {
		const v = o[k] ?? def;
		if (typeof v !== "string") throw new Error(`${path}: ${k} must be a string${def === undefined ? " (required)" : ""}`);
		return v;
	};
	const listen = /^(.+):(\d+)$/.exec(str(top, "listen"));
	if (!listen || Number(listen[2]) < 1 || Number(listen[2]) > 65535) throw new Error(`${path}: listen = "HOST:PORT"`);
	const token = str(top, "token");
	if (token.length < 16) throw new Error(`${path}: token must have at least 16 characters`);
	const origins = top.allow_origins ?? [];
	if (!Array.isArray(origins)) throw new Error(`${path}: allow_origins = ["https://..."]`);
	const ring = top.ring ?? "1M";
	const ringBytes = typeof ring === "number" ? ring : size(String(ring), path);
	const nodes = tables.map((t, i): NodeConfig => {
		const url = str(t, "url");
		if (!/^wss?:\/\//.test(url)) throw new Error(`${path}: node ${i + 1}: url = "ws://HOST:PORT/#token=SECRET"`);
		const labels: Record<string, string> = {};
		const given = t.labels ?? [];
		for (const l of Array.isArray(given) ? given : [""]) {
			const kv = /^([^=\s]+)=(.*)$/.exec(l);
			if (!kv) throw new Error(`${path}: node ${i + 1}: labels = ["key=value", ...]`);
			labels[kv[1]!] = kv[2]!;
		}
		return { name: str(t, "name"), url, clientUrl: str(t, "client_url", url), labels };
	});
	const weights = { ...DEFAULT_WEIGHTS };
	for (const [k, v] of Object.entries(place)) {
		if (!(k in weights) || typeof v !== "number") throw new Error(`${path}: [place] has numbers ${Object.keys(weights).join(", ")}`);
		weights[k as keyof Weights] = v;
	}
	const names = new Set(nodes.map((n) => n.name));
	if (names.size !== nodes.length) throw new Error(`${path}: two nodes have the same name`);
	return {
		name: str(top, "name", "kwhead"), listen: { host: listen[1]!, port: Number(listen[2]) }, token, allowOrigins: origins,
		state: str(top, "state", join(dirname(path), "state.json")), ring: ringBytes, nodes, weights,
	};
}

function stripComment(line: string): string {
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === "\"" && line[i - 1] !== "\\") quoted = !quoted;
		else if (line[i] === "#" && !quoted) return line.slice(0, i);
	}
	return line;
}

function value(s: string, where: string): Value {
	s = s.trim();
	if (s === "true" || s === "false") return s === "true";
	if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
	if (s.startsWith("\"")) return JSON.parse(s) as string;
	if (s.startsWith("[")) {
		const a = JSON.parse(s) as unknown;
		if (Array.isArray(a) && a.every((x) => typeof x === "string")) return a;
	}
	throw new Error(`${where}: a string, number, boolean or array of strings`);
}

function size(s: string, path: string): number {
	const m = /^(\d+)([KMG]?)$/i.exec(s);
	if (!m) throw new Error(`${path}: ring = "1M" (bytes, K, M or G)`);
	return Number(m[1]) * 1024 ** " KMG".indexOf((m[2] || " ").toUpperCase());
}
