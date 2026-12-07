// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A kwapp client for node/bench/chaos.mjs (d): runs a program on a node's
// GPU (openApp, js/core/kwnode/app.ts), straight to the node or through a
// head (`kwrun kwapp ...`: the head holds the EXEC stream), and prints
// "CONFIG" at the stream's configuration and "FRAMES N" each second, until
// it is killed, stopped, or its program ends ("EXIT ...").
//
//   node node/bench/chaos-app.mjs node URL|head URL [--] CMD [ARGS...]
//
// The URL comes on stdin (it carries the token), the rest as arguments.

import { readFileSync } from "node:fs";
import { KwNode } from "../../js/core/kwnode.ts";
import { KwHead } from "../../js/core/kwhead.ts";
import { openApp } from "../../js/core/kwnode/app.ts";

const [via, ...rest] = process.argv.slice(2);
const argv = rest[0] === "--" ? rest.slice(1) : rest;
const url = readFileSync(0, "utf8").trim();
// KWAPP_DIR: a directory with an executable kwapp, first in PATH (power-gpu's /usr/local/bin/kwapp was mode 644 on 2026-12-07: exit 126).
const env = { PATH: `${process.env.KWAPP_DIR ? `${process.env.KWAPP_DIR}:` : ""}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, HOME: "/kw/home/root" };
let frames = 0;
setInterval(() => console.log(`FRAMES ${frames}`), 1000);
if (via === "node") {
	const node = await KwNode.connect(url, { client: "chaos-app" });
	await node.lease({ cores: 0 });
	const app = await openApp(node, { argv, env, cwd: "/kw/home/root", size: "1280x720", fps: 60 });
	app.onConfig = () => console.log("CONFIG");
	app.onFrame = () => frames++;
	console.log(`EXIT ${JSON.stringify(await app.exit)}`);
} else {
	// Through the head: its output is the record stream; counted as bytes.
	const head = await KwHead.connect(url, { client: "chaos-app" });
	const s = await head.start({ node: "t-power", argv: ["kwapp", "--size", "1280x720", "--fps", "60", "--", ...argv], env, cwd: "/kw/home/root" },
		{ output: (_, d) => (frames += d.length > 1000 ? 1 : 0), done: (r) => console.log(`EXIT ${r instanceof Error ? r.message : r.state}`) });
	console.log(`CONFIG program ${s.program?.id}`);
}
