// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The server side of RFC 6455 for kwhead's endpoint: text and binary
// messages (fragments joined, at most `maxMessage` bytes), ping, close. No
// extensions. Incoming bytes are kept as chunks until a whole frame is
// there (one copy per frame, none per chunk); a frame goes out as its
// header and its payload, uncopied.

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export interface ServerSocket {
	send(msg: string | Uint8Array): void;
	close(code?: number): void;
	/** Bytes written and not yet sent. */
	readonly buffered: number;
	readonly closed: boolean;
	readonly remote: string;
	/** The largest message accepted (default 16 MiB); a larger one closes the socket (1009). */
	maxMessage: number;
}

export interface ServerSocketEvents {
	message(msg: string | Uint8Array): void;
	close(): void;
}

/** Accepts the upgrade `req` on `socket`; `events` comes from the caller once the socket exists. */
export function acceptWebSocket(req: IncomingMessage, socket: Socket, head: Buffer, events: (ws: ServerSocket) => ServerSocketEvents): void {
	const key = req.headers["sec-websocket-key"];
	if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket") {
		socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
		return;
	}
	const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	socket.setNoDelay(true);
	socket.setKeepAlive(true, 10_000);
	let closed = false;
	const frame = (op: number, payload: Uint8Array) => {
		if (closed) return;
		const n = payload.length;
		const h = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.alloc(10);
		if (n >= 65536) {
			h[0] = 0x80 | op;
			h[1] = 127;
			h.writeBigUInt64BE(BigInt(n), 2);
		}
		socket.cork();
		socket.write(h);
		if (n) socket.write(payload);
		socket.uncork();
	};
	const ws: ServerSocket = {
		send: (msg) => frame(typeof msg === "string" ? 1 : 2, typeof msg === "string" ? Buffer.from(msg) : msg),
		close: (code = 1000) => {
			frame(8, Buffer.from([code >> 8, code & 255]));
			closed = true;
			socket.end();
		},
		get buffered() {
			return socket.writableLength;
		},
		get closed() {
			return closed;
		},
		remote: `${socket.remoteAddress}:${socket.remotePort}`,
		maxMessage: 16 << 20,
	};
	const ev = events(ws);
	/** Bytes received and not yet parsed: `buf`, then `more` (not yet joined). */
	let buf: Buffer = Buffer.alloc(0);
	let more: Buffer[] = [], moreLen = 0;
	/** Bytes the frame at the start of `buf` needs. */
	let need = 2;
	let frags: Buffer[] = [], fragOp = 0, fragLen = 0;
	const fail = (code: number) => {
		ws.close(code);
		socket.destroy();
	};
	const onData = (chunk: Buffer) => {
		more.push(chunk);
		moreLen += chunk.length;
		if (buf.length + moreLen < need) return;
		buf = Buffer.concat([buf, ...more]);
		more = [];
		moreLen = 0;
		need = 2;
		while (buf.length >= 2 && !closed) {
			const fin = buf[0]! & 0x80, op = buf[0]! & 15, masked = buf[1]! & 0x80;
			let len = buf[1]! & 127, off = 2;
			if (len === 126) {
				if (buf.length < 4) return void (need = 4);
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) return void (need = 10);
				const big = buf.readBigUInt64BE(2);
				if (big > BigInt(ws.maxMessage)) return fail(1009);
				len = Number(big);
				off = 10;
			}
			// Clients mask every frame (RFC 6455, 5.1).
			if (!masked) return fail(1002);
			// Control frames are short and whole; a continuation needs a message open, a new message none (5.4, 5.5).
			if (op >= 8 ? len > 125 || !fin : op === 0 ? !frags.length : frags.length > 0) return fail(1002);
			if (len > ws.maxMessage) return fail(1009);
			if (buf.length < off + 4 + len) return void (need = off + 4 + len);
			const mask = buf.subarray(off, off + 4);
			// The bytes are this parser's own (a socket chunk, or a concatenation): unmasked in place.
			const payload = buf.subarray(off + 4, off + 4 + len);
			for (let i = 0; i < len; i++) payload[i]! ^= mask[i & 3]!;
			buf = buf.subarray(off + 4 + len);
			if (op === 8) {
				ws.close();
				return;
			}
			if (op === 9) {
				frame(10, payload);
				continue;
			}
			if (op === 10) continue;
			if (op !== 0) {
				frags = [];
				fragOp = op;
				fragLen = 0;
			}
			frags.push(payload);
			fragLen += len;
			if (fragLen > ws.maxMessage) return fail(1009);
			if (!fin) continue;
			const msg = frags.length === 1 ? frags[0]! : Buffer.concat(frags);
			frags = [];
			ev.message(fragOp === 1 ? msg.toString("utf8") : new Uint8Array(msg.buffer, msg.byteOffset, msg.length));
		}
	};
	socket.on("data", onData);
	// http.Server's sockets are half-open: a client gone without a close frame (its FIN) would leave
	// this side open and unread (CLOSE-WAIT), its session never closed and its programs never hung up.
	socket.on("end", () => {
		closed = true;
		socket.end();
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		closed = true;
		ev.close();
	});
	if (head.length) onData(Buffer.from(head));
}
