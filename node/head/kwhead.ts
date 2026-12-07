#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwhead: the machine's control plane (node/head/README.md). Reads
// kwhead.toml, connects to its kwnodes (nodes.ts) and serves the head
// (head.ts) until SIGINT or SIGTERM, then stops it cleanly.
//
//   node node/head/kwhead.ts --config /root/kwhead/kwhead.toml   # --check: validate and exit

import { readFileSync } from "node:fs";
import { parseConfig, type HeadConfig } from "./config.ts";
import { createHead } from "./head.ts";
import { NodeLink } from "./nodes.ts";

const args = process.argv.slice(2);
const configPath = args.includes("--config") ? args[args.indexOf("--config") + 1] : undefined;
if (!configPath) {
	process.stderr.write("usage: kwhead.ts --config kwhead.toml [--check]\n");
	process.exit(2);
}
const log = (msg: string) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`);

let config: HeadConfig;
try {
	config = parseConfig(readFileSync(configPath, "utf8"), configPath);
} catch (e) {
	process.stderr.write(`kwhead: ${(e as Error).message}\n`);
	process.exit(2);
}
log(`${config.name}: ${config.nodes.length} nodes (${config.nodes.map((n) => n.name).join(", ")}), registry ${config.state}, ${config.ring} bytes of output kept per program`);
if (args.includes("--check")) process.exit(0);

const links = config.nodes.map((n) => new NodeLink(n, log));
const head = createHead(config, links, log);
for (const l of links) l.start();
try {
	const a = await head.listen(config.listen.port, config.listen.host);
	log(`listening on ${a.address}:${a.port}`);
} catch (e) {
	log(`listen: ${(e as Error).message}`);
	process.exit(1);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.once(sig, () => {
		log(`${sig}: saving the registry, stopping`);
		const stopped = head.close().then(() => {
			for (const l of links) l.stop();
		});
		// A client that does not let go does not hold the exit up.
		void Promise.race([stopped, new Promise((r) => setTimeout(r, 2000))]).then(() => process.exit(0));
	});
}
