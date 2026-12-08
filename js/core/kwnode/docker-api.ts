// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A node's Docker Engine API (node/README.md, Docker: the `docker` service,
// Docker's unix socket there) from this side: one HTTP/1.1 request per
// SERVICE stream (Connection: close), its response read whole. The calls a
// machine's window makes: the containers (running and stopped), start, stop,
// remove, and a container's last log lines (Docker's multiplexed stream
// format when the container has no TTY). The node must offer the service and
// this connection hold a lease (KwNode.lease({ cores: 0 }) is enough).

import type { KwNode } from "../kwnode.ts";

/** A container as `GET /containers/json?all=1` lists it (the fields the window shows). */
export interface DockerContainer {
	Id: string;
	Names: string[];
	Image: string;
	State: string;
	Status: string;
	Created: number;
	Ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[];
	Labels?: Record<string, string>;
}

export interface DockerResponse {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
}

const enc = new TextEncoder(), dec = new TextDecoder();

/** One request to the node's Docker API; rejects when the node has no `docker` service or the stream fails. */
export async function dockerRequest(node: KwNode, method: string, path: string, body?: unknown): Promise<DockerResponse> {
	const s = await node.openStream("service", "docker");
	try {
		const payload = body === undefined ? null : enc.encode(JSON.stringify(body));
		const head = `${method} ${path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n` +
			(payload ? `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n` : method === "POST" ? "Content-Length: 0\r\n" : "") + "\r\n";
		const w = s.writable.getWriter();
		await w.write(enc.encode(head));
		if (payload) await w.write(payload);
		const parts: Uint8Array[] = [];
		for await (const chunk of s.readable as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
		return parseResponse(concat(parts));
	} finally {
		s.close();
	}
}

/** The JSON of a request that must succeed (2xx); else its message. */
async function dockerJson<T>(node: KwNode, method: string, path: string, body?: unknown): Promise<T> {
	const r = await dockerRequest(node, method, path, body);
	const text = dec.decode(r.body);
	if (r.status < 200 || r.status >= 300) {
		let msg = text.trim();
		try { msg = (JSON.parse(text) as { message?: string }).message ?? msg; } catch {}
		throw new Error(`docker: ${msg || `HTTP ${r.status}`}`);
	}
	return (text ? JSON.parse(text) : undefined) as T;
}

export const dockerContainers = (node: KwNode): Promise<DockerContainer[]> => dockerJson(node, "GET", "/containers/json?all=1");
export const dockerStart = (node: KwNode, id: string): Promise<void> => dockerJson(node, "POST", `/containers/${encodeURIComponent(id)}/start`);
export const dockerStop = (node: KwNode, id: string): Promise<void> => dockerJson(node, "POST", `/containers/${encodeURIComponent(id)}/stop?t=10`);
export const dockerRemove = (node: KwNode, id: string): Promise<void> => dockerJson(node, "DELETE", `/containers/${encodeURIComponent(id)}?force=1`);

/** A container's last `tail` log lines, stdout and stderr interleaved as Docker kept them. */
export async function dockerLogs(node: KwNode, id: string, tail = 300): Promise<string> {
	const r = await dockerRequest(node, "GET", `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=0&tail=${tail}`);
	if (r.status !== 200) throw new Error(`docker: ${dec.decode(r.body).trim() || `HTTP ${r.status}`}`);
	return dec.decode(demux(r.body));
}

/**
 * Docker's multiplexed stream (a container without a TTY): frames of an
 * 8-byte header (stream 0-2, three zero bytes, a big-endian u32 length) and
 * the bytes; a TTY's log is the bytes alone.
 */
export function demux(b: Uint8Array): Uint8Array {
	const framed = (o: number) => o + 8 <= b.length && b[o]! <= 2 && b[o + 1] === 0 && b[o + 2] === 0 && b[o + 3] === 0;
	if (!framed(0)) return b;
	const out: Uint8Array[] = [];
	let o = 0;
	while (framed(o)) {
		const n = new DataView(b.buffer, b.byteOffset + o + 4, 4).getUint32(0);
		out.push(b.subarray(o + 8, o + 8 + n));
		o += 8 + n;
	}
	return concat(out);
}

/** An HTTP/1.1 response read whole: status, headers (lower case), the body (chunked decoded). */
export function parseResponse(b: Uint8Array): DockerResponse {
	let end = -1;
	for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) { end = i; break; }
	if (end < 0) throw new Error("docker: a response without headers");
	const [line = "", ...rest] = dec.decode(b.subarray(0, end)).split("\r\n");
	const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(line)?.[1] ?? NaN);
	if (!Number.isFinite(status)) throw new Error(`docker: not HTTP (${line.slice(0, 40)})`);
	const headers: Record<string, string> = {};
	for (const h of rest) {
		const i = h.indexOf(":");
		if (i > 0) headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
	}
	let body = b.subarray(end + 4);
	if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = unchunk(body);
	return { status, headers, body };
}

function unchunk(b: Uint8Array): Uint8Array {
	const out: Uint8Array[] = [];
	let o = 0;
	while (o < b.length) {
		let e = o;
		while (e + 1 < b.length && !(b[e] === 13 && b[e + 1] === 10)) e++;
		const n = parseInt(dec.decode(b.subarray(o, e)), 16);
		if (!Number.isFinite(n) || n === 0) break;
		out.push(b.subarray(e + 2, e + 2 + n));
		o = e + 2 + n + 2;
	}
	return concat(out);
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}
