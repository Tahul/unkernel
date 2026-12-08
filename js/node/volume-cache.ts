// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A node volume's local cache in files (core/kwnode/volume.ts,
// VolumeCacheStore): DIR/KEY.blocks (sparse, the blocks at their offsets),
// DIR/KEY.state, DIR/KEY.intents, and DIR/client (this machine's client id,
// made once, shared by its caches).

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { VolumeCacheStore } from "../core/kwnode/volume.ts";

/** The cache store of volume `key` (NODE-NAME) under `dir` (made if missing). */
export function fileCacheStore(dir: string, key: string): VolumeCacheStore {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const idFile = path.join(dir, "client");
	let id: Buffer;
	try {
		id = fs.readFileSync(idFile);
		if (id.length !== 8) throw new Error("bad id");
	} catch {
		id = randomBytes(8);
		fs.writeFileSync(idFile, id, { mode: 0o600 });
	}
	const safe = key.replace(/[^A-Za-z0-9._-]/g, "_");
	const blocks = fs.openSync(path.join(dir, `${safe}.blocks`), fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
	const stateFile = path.join(dir, `${safe}.state`);
	const intentsFile = path.join(dir, `${safe}.intents`);
	return {
		client: id.readBigUInt64LE(0) || 1n,
		read(off, out) {
			let done = 0;
			while (done < out.length) {
				const n = fs.readSync(blocks, out, done, out.length - done, off + done);
				if (!n) {
					out.fill(0, done);
					return;
				}
				done += n;
			}
		},
		write(off, data) {
			let done = 0;
			while (done < data.length) done += fs.writeSync(blocks, data, done, data.length - done, off + done);
		},
		loadState: () => (fs.existsSync(stateFile) ? new Uint8Array(fs.readFileSync(stateFile)) : undefined),
		saveState(state) {
			// The blocks the state claims reach storage before it does.
			fs.fsyncSync(blocks);
			const tmp = fs.openSync(`${stateFile}.tmp`, "w", 0o600);
			try {
				let done = 0;
				while (done < state.length) done += fs.writeSync(tmp, state, done, state.length - done);
				fs.fsyncSync(tmp);
			} finally {
				fs.closeSync(tmp);
			}
			fs.renameSync(`${stateFile}.tmp`, stateFile);
			fs.rmSync(intentsFile, { force: true });
		},
		appendIntent: (rec) => fs.appendFileSync(intentsFile, rec),
		loadIntents: () => (fs.existsSync(intentsFile) ? new Uint8Array(fs.readFileSync(intentsFile)) : undefined),
	};
}
