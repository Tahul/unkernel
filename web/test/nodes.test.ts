// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for the resource machines (src/nodes.ts) without a DOM or a
// node: the setting's lines, the Settings rows' token field, what a probe
// reports for machines that answer, refuse or never answer (and that no
// token gets into it), and the GPU routing the boot does from the offers.
//
//   node --test web/test/nodes.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { formatNodes, joinNodeUrl, nodeBlocker, nodeHost, parseNodes, probeNodes, redactTokens, routeNodes, splitNodeUrl, type NodeConnect, type NodeFound, type NodeOffer } from "../src/nodes.ts";

const A = "ws://a.lan:7443/#token=s3cret-a", B = "wss://b.example/#token=s3cret-b", C = "ws://c.lan:7443/#token=s3cret-c";
const offer = (name: string, gpuVk = false, gpuGl = false): NodeOffer => ({ name, gpuVk, gpuGl });

test("parseNodes and formatNodes: one machine per line", () => {
	const v = `${A} 4 gpu\n  \n${B}\n`;
	assert.deepEqual(parseNodes(v), [{ url: A, cores: "4", gpu: true }, { url: B, cores: "", gpu: false }]);
	assert.equal(formatNodes(parseNodes(v)), `${A} 4 gpu\n${B}`);
	assert.equal(formatNodes([{ url: " ", cores: "2", gpu: true }]), "");
});

test("nodeHost and redactTokens: no token shown", () => {
	assert.equal(nodeHost(A), "a.lan:7443");
	assert.equal(nodeHost("not a url#token=s3cret"), "not a url#token=…");
	assert.equal(redactTokens(`cannot connect to ${A} (closed)`), "cannot connect to ws://a.lan:7443/#token=… (closed)");
	assert.equal(redactTokens("ws://h/?token=abc&x=1"), "ws://h/?token=…&x=1");
	assert.doesNotMatch(redactTokens(`${A} ${B}`), /s3cret/);
});

test("splitNodeUrl and joinNodeUrl: the token in a field of its own", () => {
	assert.deepEqual(splitNodeUrl(A), { url: "ws://a.lan:7443/", token: "s3cret-a" });
	assert.deepEqual(splitNodeUrl("ws://h/"), { url: "ws://h/", token: "" });
	assert.deepEqual(splitNodeUrl("ws://h/#x=1&token=t%2Bu&y=2"), { url: "ws://h/", token: "t+u" });
	assert.equal(joinNodeUrl("ws://h/", "t+u"), "ws://h/#token=t%2Bu");
	assert.equal(joinNodeUrl("ws://h/#old", ""), "ws://h/");
	for (const u of [A, B]) assert.equal(joinNodeUrl(splitNodeUrl(u).url, splitNodeUrl(u).token), u);
});

test("nodeBlocker: ws(s) only, no ws:// from https", () => {
	assert.equal(nodeBlocker(A, "http:"), null);
	assert.match(nodeBlocker(A, "https:")!, /mixed content/);
	assert.equal(nodeBlocker(B, "https:"), null);
	assert.equal(nodeBlocker("http://x/", "http:"), "not a ws:// or wss:// URL");
	assert.equal(nodeBlocker("x", "http:"), "not a URL");
});

test("probeNodes: every machine at once, each connection closed, errors without tokens", async () => {
	const closed: string[] = [];
	let inFlight = 0, most = 0;
	const connect: NodeConnect = async (url, opts) => {
		assert.equal(opts.timeout, 50);
		inFlight++;
		most = Math.max(most, inFlight);
		await new Promise((r) => setTimeout(r, 10));
		inFlight--;
		if (url === B) throw new Error(`cannot connect to ${url}`);
		return { offer: { ...offer("a", true, true), cores: 8 } as NodeOffer, close: () => closed.push(url) };
	};
	const found = await Promise.race([
		probeNodes([{ url: A, gpu: true }, { url: B, gpu: true }], connect, 50),
		new Promise<never>((_, j) => setTimeout(() => j(new Error("probe hung")), 1000)),
	]);
	assert.equal(most, 2);
	assert.deepEqual(closed, [A]);
	assert.deepEqual(found, [{ url: A, offer: offer("a", true, true) }, { url: B, error: "cannot connect to wss://b.example/#token=…" }]);
	assert.doesNotMatch(JSON.stringify(found.map((f) => ("error" in f ? f.error : f.offer))), /s3cret/);
});

test("routeNodes: a ticked machine without a GPU leaves the guest's GPU to this browser", () => {
	const nodes = [{ url: A, gpu: true }];
	const r = routeNodes(nodes, [{ url: A, offer: offer("cpu-box") }], { vk: true, gl: true });
	assert.deepEqual(r, { nodes, whys: [], vkNode: null, glNode: null });
});

test("routeNodes: the first ticked machine offering each renders it", () => {
	const nodes = [{ url: A, gpu: false }, { url: B, gpu: true }, { url: C, gpu: true }];
	const found: NodeFound[] = [{ url: A, offer: offer("a", true, true) }, { url: B, offer: offer("b", false, true) }, { url: C, offer: offer("c", true, true) }];
	const r = routeNodes(nodes, found, { vk: true, gl: true });
	assert.equal(r.vkNode, "c");
	assert.equal(r.glNode, "b");
	assert.equal(r.nodes.length, 3);
	// Not wanted (?vk=0, a distro without the driver): this browser's choice stands (off).
	assert.deepEqual(routeNodes(nodes, found, { vk: false, gl: false }), { nodes, whys: [], vkNode: null, glNode: null });
});

test("routeNodes: machines that did not answer leave the boot, said by host only", () => {
	const nodes = [{ url: A, gpu: true, cores: 4 }, { url: B, gpu: true }];
	const r = routeNodes(nodes, [{ url: A, error: "no answer from ws://a.lan:7443/ within 5000 ms" }, { url: B, offer: offer("b", true, false) }], { vk: true, gl: true });
	assert.deepEqual(r.nodes, [{ url: B, gpu: true }]);
	assert.deepEqual(r.whys, ["a.lan:7443: no answer from ws://a.lan:7443/ within 5000 ms"]);
	assert.equal(r.vkNode, "b");
	assert.equal(r.glNode, null);
});
