// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A node's volumes in the guest (node/README.md, Volumes): each mounted at
// its configured path or /mnt/NODE/NAME, where `df -h` lists it. A shared
// volume is an NFSv4.2 mount (NFSv3 where v4 fails: a macOS node, nfs3())
// of the node's export through its "nfs"
// service (at the node's address in the guest's network, network.ts),
// with FS-Cache on the data disk when the guest has one, and the node's
// changes to it relayed to the guest's kernel (/proc/kw-notify) through
// `kwbox vol notify` on vsock port 1025. A block volume is claimed and
// attached as a disk while the guest runs (KernelHandle.attachVolume()),
// mounted as ext4, grown to its size, its free space given back hourly
// (fstrim). The guest's files are written as root through kwtty, with
// fixed scripts: names and paths are checked before they reach one.

import type { KwNode, KwNodeVolume } from "../kwnode.ts";
import type { Vsock, VsockConnection } from "../vsock.ts";
import type { NodeGuest } from "./nodes.ts";
import type { ServiceNode } from "./service.ts";

/** The guest's `kwbox vol notify` connects here. */
export const NOTIFY_PORT = 1025;
/** A path a script may take as it is. */
const SAFE_PATH = /^\/[A-Za-z0-9._+@\/-]*$/;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export interface VolumesOptions {
	/** The guest's data disk, "URL NAME" (createKernel's dataVolume): not mounted again. */
	dataVolume?: { url: string; name: string };
	/** Whether to attach NODE's volume NAME (default: all). */
	enabled?: (node: string, name: string) => boolean;
	/** A block volume's local cache cap in bytes (0: none). */
	cacheBytes?: number;
	/** Shown to another guest that finds a block volume held. */
	holder: string;
}

/**
 * The guest's notify connection (kwbox vol notify): the nodes' changes, as
 * lines "KIND /PATH". Started in the guest at the first shared volume;
 * changes made before it connects are dropped (they are notifications: the
 * files are right regardless).
 */
export class NotifyRelay {
	#conn: VsockConnection | null = null;
	#writer: WritableStreamDefaultWriter<Uint8Array | string> | null = null;
	#started = false;
	#guest: NodeGuest;
	#log: (msg: string) => void;
	#listener: { close(): void };

	constructor(vsock: Vsock, guest: NodeGuest, log: (msg: string) => void) {
		this.#guest = guest;
		this.#log = log;
		this.#listener = vsock.listen(NOTIFY_PORT, (conn) => {
			this.#writer?.releaseLock();
			this.#conn?.close();
			this.#conn = conn;
			this.#writer = conn.writable.getWriter();
			void conn.closed.then(() => {
				if (this.#conn !== conn) return;
				this.#conn = null;
				this.#writer = null;
			});
		});
	}

	/** Starts the guest's side (once; again if it went away). */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		void this.#guest.exec("kwbox", ["vol", "notify"], { user: "root" }).then((r) => {
			if (r.exitCode !== 0) {
				this.#started = false;
				this.#log(`[host] volumes: no change notifications in the guest: ${String(r.stderr).trim() || `exit ${r.exitCode}`}`);
			}
		}, (e: Error) => {
			this.#started = false;
			this.#log(`[host] volumes: no change notifications in the guest: ${e.message}`);
		});
	}

	/** Changes under guest directory `mount` (`records`: a WATCH stream's DATA). */
	relay(mount: string, records: Uint8Array): void {
		const w = this.#writer;
		if (!w) return;
		const dec = new TextDecoder();
		let lines = "";
		for (let o = 0; o + 3 <= records.length;) {
			const kind = String.fromCharCode(records[o]!);
			const n = records[o + 1]! | (records[o + 2]! << 8);
			const rel = dec.decode(records.subarray(o + 3, o + 3 + n));
			o += 3 + n;
			if (!"CDMA".includes(kind) || rel.includes("\n") || rel.split("/").includes("..")) continue;
			lines += `${kind} ${rel ? `${mount}/${rel}` : mount}\n`;
		}
		if (lines) void w.write(lines).catch(() => {});
	}

	close(): void {
		this.#listener.close();
		this.#conn?.close();
	}
}

const mountShared = (mnt: string, addr: string, exp: string) => `set -e
m='${mnt}'
mkdir -p "$m"
fsc=
# FS-Cache on the data disk, once per boot (kwbox vol fscache keeps it bound).
if mountpoint -q /data && [ -e /dev/cachefiles ]; then
	[ -e /run/kw-fscache ] || { kwbox vol fscache /data/kw-fscache && : > /run/kw-fscache; }
	[ -e /run/kw-fscache ] && fsc=,fsc
fi
for i in $(seq 60); do ip route get ${addr} >/dev/null 2>&1 && break; sleep 1; done
mount -t nfs4 -o vers=4.2,soft,timeo=100,retrans=3$fsc,addr=${addr} '${addr}:${exp}' "$m" 2>/dev/null ||
${nfs3(addr, `'${addr}:${exp}'`, '"$m"', "$fsc")}`;

/**
 * NFSv3 over TCP without the portmapper or the lock manager: a macOS node,
 * whose nfsd serves v3 only, its MOUNT at port 4049 (its "port:4049"
 * service at the node's address; node/README.md, macOS nodes).
 */
export const nfs3 = (addr: string, src: string, dir: string, extra = "") =>
	`mount -i -t nfs -o vers=3,proto=tcp,port=2049,mountport=4049,mountproto=tcp,nolock,soft,timeo=100,retrans=3${extra},addr=${addr},mountaddr=${addr} ${src} ${dir}`;

/**
 * Formats DEV as ext4 labelled NAME when it holds nothing (no ext
 * superblock, its first 64 KiB zeros): a macOS node without mke2fs leaves
 * its images blank (node/README.md, macOS nodes, Block volumes).
 */
export const formatBlank = (dev: string, name: string) => `if [ "$(dd if=${dev} bs=1 skip=1080 count=2 2>/dev/null | od -An -tx1 | tr -d ' \\n')" != 53ef ] &&
	[ -z "$(dd if=${dev} bs=65536 count=1 2>/dev/null | tr -d '\\000' | head -c 1)" ]; then
	command -v mkfs.ext4 >/dev/null || { command -v apk >/dev/null && apk add -q e2fsprogs >/dev/null 2>&1; } || true
	mkfs.ext4 -q -L '${name.slice(0, 16)}' -m 0 -E lazy_itable_init=1,lazy_journal_init=1 ${dev}
fi`;

/**
 * Mounts disk /dev/DEV at MNT (formatted first if it is blank: formatBlank()): first at a place of its own, its files seeded
 * from MNT's when the volume is new (empty but lost+found) and MNT is not,
 * then moved there; grown to the disk; given to the image's user (uid 1000)
 * when new, unless it is /home; trimmed every hour.
 */
const mountBlock = (dev: string, mnt: string, name: string) => `set -e
d=/dev/${dev} m='${mnt}' t=/run/kw-vol/${name}
for i in $(seq 100); do [ -b $d ] && break; sleep 0.1; done
[ -b $d ] || { echo "no $d"; exit 3; }
mkdir -p "$m" "$t"
${formatBlank("$d", name)}
# A link, not a disk: read ahead 4 MiB (many requests in flight, not one 128 KiB one per round trip).
echo 4096 > /sys/block/${dev}/queue/read_ahead_kb 2>/dev/null || true
mount -t ext4 -o noatime,errors=remount-ro $d "$t"
kwbox growfs $d "$t" >/dev/null 2>&1 || true
if [ -z "$(ls -A "$t" | grep -vx lost+found)" ]; then
	if ! mountpoint -q "$m" && [ -n "$(ls -A "$m" 2>/dev/null)" ]; then cp -a "$m"/. "$t"/; fi
	if [ "$m" != /home ] && [ "$(stat -c %u "$t")" = 0 ] && awk -F: '$3 == 1000 { f = 1 } END { exit !f }' /etc/passwd; then chown 1000:1000 "$t"; fi
fi
mount --move "$t" "$m"
rmdir "$t" 2>/dev/null || true
(setsid sh -c 'while sleep 3600; do fstrim "$1" >/dev/null 2>&1; done' sh "$m" </dev/null >/dev/null 2>&1 &)`;

/**
 * Attaches and mounts `node`'s volumes (OFFER bit 10). `address`: the node's
 * address in the guest's network (its "nfs" service at port 2049), needed
 * for shared volumes. Returns the guest paths mounted, the shared tree /kw
 * among them if the node has a shared volume mounted there.
 */
export async function attachVolumes(node: KwNode, sn: ServiceNode | undefined, url: string, guest: NodeGuest, address: string | undefined,
	notify: NotifyRelay | undefined, opts: VolumesOptions, log: (msg: string) => void, closed: () => boolean): Promise<string[]> {
	const name = node.offer.name;
	let list: KwNodeVolume[];
	try {
		list = await node.volumes();
	} catch (e) {
		log(`[host] kwnode ${name}: no volumes: ${(e as Error).message}`);
		return [];
	}
	const mounted: string[] = [];
	const nodeDir = SAFE_NAME.test(name) ? name : "node";
	for (const v of list) {
		if (closed()) break;
		if (!SAFE_NAME.test(v.name) || (opts.enabled && !opts.enabled(name, v.name))) continue;
		if (opts.dataVolume && opts.dataVolume.url === url && opts.dataVolume.name === v.name) continue;
		const mnt = v.path || `/mnt/${nodeDir}/${v.name}`;
		if (!SAFE_PATH.test(mnt) || mnt.split("/").includes("..")) {
			log(`[host] volume ${name}:${v.name}: its path ${JSON.stringify(mnt)} is refused`);
			continue;
		}
		try {
			if (v.mode === "shared") {
				if (!address || !sn) throw new Error("the guest has no network to the node, or the node no services");
				if (!SAFE_PATH.test(v.export)) throw new Error(`its export ${JSON.stringify(v.export)} is refused`);
				const r = await guest.exec("sh", ["-c", mountShared(mnt, address, v.export)], { user: "root" });
				if (r.exitCode !== 0) throw new Error(String(r.stderr).trim() || String(r.stdout).trim() || `exit ${r.exitCode}`);
				mounted.push(mnt);
				log(`[host] volume ${name}:${v.name}: shared, at ${mnt} (NFS, every guest of the node sees it)`);
				if (notify) {
					notify.start();
					void watch(sn, v.name, mnt, notify, closed);
				}
			} else {
				if (v.holder && v.holder !== opts.holder) throw new Error(`in use by ${v.holder}`);
				const i = await guest.attachVolume({ url, name: v.name, holder: opts.holder, cacheBytes: opts.cacheBytes });
				const dev = `wd${String.fromCharCode(97 + i)}`;
				const r = await guest.exec("sh", ["-c", mountBlock(dev, mnt, v.name)], { user: "root" });
				if (r.exitCode !== 0) throw new Error(String(r.stderr).trim() || String(r.stdout).trim() || `exit ${r.exitCode}`);
				mounted.push(mnt);
				log(`[host] volume ${name}:${v.name}: /dev/${dev} at ${mnt} (${gib(v.size)}, ext4, this guest's alone)`);
			}
		} catch (e) {
			log(`[host] volume ${name}:${v.name}: not mounted: ${(e as Error).message}`);
		}
	}
	return mounted;
}

/** Relays shared volume `name`'s changes for as long as the guest runs, opening its WATCH stream again when it ends. */
async function watch(sn: ServiceNode, name: string, mnt: string, notify: NotifyRelay, closed: () => boolean): Promise<void> {
	for (let wait = 500; !closed(); wait = Math.min(wait * 2, 10_000)) {
		try {
			const s = await sn.watch(name);
			wait = 500;
			for await (const chunk of s.readable as unknown as AsyncIterable<Uint8Array>) notify.relay(mnt, chunk);
		} catch {}
		if (!closed()) await new Promise((r) => setTimeout(r, wait));
	}
}

const gib = (n: number) => (n >= 2 ** 40 ? `${(n / 2 ** 40).toFixed(1)} TiB` : n >= 2 ** 30 ? `${Math.round(n / 2 ** 30)} GiB` : `${Math.round(n / 2 ** 20)} MiB`);
