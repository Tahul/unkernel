// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead's WebSocket endpoint (node/head/ws.ts) when the client goes
// without a close frame (its process exited or was killed: the OS sends
// FIN): the session must end, so that the head hangs up the programs the
// client owned. http.Server's sockets are half-open, so a FIN alone used to
// leave the socket in CLOSE-WAIT, unread, and the session open for good
// (found by node/bench/chaos.mjs: an owned program ran on after its
// client was killed). A loopback server, a raw TCP client.
//
//   node --test test/chaos/head-halfclose.test.ts

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import test from "node:test";
import { acceptWebSocket } from "../../node/head/ws.ts";

/** A server whose sessions report their close; a client that did the handshake. */
async function pair(): Promise<{ client: Socket; closed: Promise<void>; done(): void }> {
	let closedNow!: () => void;
	const closed = new Promise<void>((r) => (closedNow = r));
	const server = createServer();
	server.on("upgrade", (req, socket: Socket, head) => acceptWebSocket(req, socket, head, () => ({ message() {}, close: closedNow })));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	const client = connect(port, "127.0.0.1");
	await new Promise<void>((r) => client.once("connect", r));
	client.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
	await new Promise<void>((r) => client.once("data", () => r()));
	return { client, closed, done: () => (client.destroy(), server.close()) };
}

const within = (p: Promise<void>, ms: number) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

test("a client's FIN without a close frame ends its session", async () => {
	const { client, closed, done } = await pair();
	try {
		client.end();
		assert.ok(await within(closed, 2000), "the session did not close within 2 s of the client's FIN");
	} finally {
		done();
	}
});

test("a client destroyed (its process killed) ends its session", async () => {
	const { client, closed, done } = await pair();
	try {
		client.destroy();
		assert.ok(await within(closed, 2000), "the session did not close within 2 s");
	} finally {
		done();
	}
});
