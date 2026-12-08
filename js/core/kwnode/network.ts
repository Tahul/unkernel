// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the nodes serve in the guest's network (node/README.md, The shared
// tree, Docker, Network): /kw from the first node with an "nfs" service at
// 10.0.2.4:2049, mounted by the guest; each node that offers services at
// an address of its own (10.0.2.100 on, its Docker API at port 2375, its
// other ports as its "port:PORT" services), named in the guest's
// /etc/hosts; and the nodes' kw network (10.88.0.0/16, their containers)
// through the first such node's "net:IP:PORT". Each guest connection is a
// SERVICE stream (service.ts). The guest's files are written as root
// through kwtty, with fixed scripts: node names are checked as host names
// before they reach one.

import { SERVICES_ADDRESS } from "../net.ts";
import type { NodeGuest } from "./nodes.ts";
import { serviceConnection, type ServiceNode } from "./service.ts";
import { nfs3 } from "./volumes.ts";

/** NFS's port, at SERVICES_ADDRESS in the guest. */
const NFS_PORT = 2049;
/** NFSv3's MOUNT on a macOS node (its "port:4049" service; volumes.ts nfs3()). */
const MOUNT_PORT = 4049;
/**
 * Mounts /kw once the guest's network can reach SERVICES_ADDRESS (its DHCP
 * may come after kwtty). lookupcache=positive: a file another machine made
 * (a node's program or container) is there at once, not after the
 * attribute cache expires. soft,timeo=100,retrans=3: while its node is
 * lost, an operation on /kw fails (EIO) after about 30 s instead of hanging
 * forever, and the mount works again once the node is back (service.ts
 * connects again). A node that serves NFSv3 only (macOS) gets a v3 mount
 * of its export "/kw".
 */
const MOUNT_KW = `grep -qw nfs /proc/filesystems || grep -qw nfs4 /proc/filesystems || { echo "the kernel has no NFS client"; exit 3; }
mkdir -p /kw || exit
for i in $(seq 60); do ip route get ${SERVICES_ADDRESS} >/dev/null 2>&1 && break; sleep 1; done
mount -t nfs4 -o vers=4.2,soft,timeo=100,retrans=3,lookupcache=positive,addr=${SERVICES_ADDRESS} ${SERVICES_ADDRESS}:/ /kw 2>/dev/null ||
${nfs3(SERVICES_ADDRESS, `${SERVICES_ADDRESS}:/kw`, "/kw", ",lookupcache=positive")}`;

/**
 * /kw in the guest: `node`'s "nfs" service, if it has one (false: the next
 * node may serve it). The mount goes on in the background, one log line
 * either way.
 */
export async function mountKw(node: ServiceNode, guest: NodeGuest, log: (msg: string) => void): Promise<boolean> {
	const name = node.name;
	try {
		(await node.open("nfs")).close();
	} catch (e) {
		log(`[host] kwnode ${name}: no /kw: ${(e as Error).message}`);
		return false;
	}
	if (!guest.serveNet(NFS_PORT, (ev) => serviceConnection(node, "nfs", ev))) {
		log(`[host] kwnode ${name}: no /kw: the guest has no network`);
		return true;
	}
	guest.serveNet(MOUNT_PORT, (ev) => serviceConnection(node, `port:${MOUNT_PORT}`, ev));
	void mountNfs(guest, name, log);
	return true;
}

async function mountNfs(guest: NodeGuest, name: string, log: (msg: string) => void): Promise<void> {
	try {
		const r = await guest.exec("sh", ["-c", MOUNT_KW], { user: "root" });
		log(r.exitCode === 0 ? `[host] /kw: kwnode ${name}'s, over NFS at ${SERVICES_ADDRESS}`
			: `[host] kwnode ${name}: no /kw: ${String(r.stderr).trim() || String(r.stdout).trim() || `exit ${r.exitCode}`}`);
	} catch (e) {
		log(`[host] kwnode ${name}: no /kw: ${(e as Error).message}`);
	}
}

/** `node` accepts SERVICE streams `name` (one opened and closed). */
async function hasService(node: ServiceNode, name: string): Promise<boolean> {
	try {
		(await node.open(name)).close();
		return true;
	} catch {
		return false;
	}
}

// --- Docker: each node with services at an address of its own --------------------

/** The first node's address is 10.0.2.<this>, the next one's the one after. */
export const NODE_ADDRESS_FIRST = 100;
/** Docker's unencrypted API port: the node's "docker" service. */
const DOCKER_PORT = 2375;
/** A node name /etc/hosts and a docker context take as they are. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
/** The guest's list of nodes with Docker, `NAME ADDRESS` per line: the docker shim makes a context of each. */
const DOCKER_NODES = "/run/kw-docker";
/** Each node's lease (DOCKER_LEASES/NAME: its id): the shim labels attached runs with it, and the node removes them when the lease ends (node/src/docker.zig). */
const DOCKER_LEASES = "/run/kw-docker-lease";

export interface NamedNode {
	name: string;
	address: string;
	docker: Promise<boolean>;
	service: ServiceNode;
}

/** Serves `node`'s services at `address` in the guest's network: port 2375 its "docker", 2049 its "nfs" (its shared volumes), any other its "port:PORT". */
export function serveNode(node: ServiceNode, guest: NodeGuest, address: string): NamedNode | undefined {
	if (!guest.serveNet(0, (ev, port) => serviceConnection(node, port === DOCKER_PORT ? "docker" : port === NFS_PORT ? "nfs" : `port:${port}`, ev), address)) return undefined;
	return { name: node.name, address, docker: hasService(node, "docker"), service: node };
}

// --- The kw network: the nodes' containers by address -----------------------------

/** The nodes' Docker networks "kw", one /24 each, routed between the nodes (node/README.md, Network). */
const KW_NETWORK = "10.88.0.0/16";

/** Serves KW_NETWORK in the guest's network from `node`'s "net:IP:PORT" services (a node without them resets each connection). */
export function serveKwNetwork(node: ServiceNode, guest: NodeGuest, log: (msg: string) => void): boolean {
	if (!guest.serveNet(0, (ev, port, address) => serviceConnection(node, `net:${address}:${port}`, ev), KW_NETWORK)) return false;
	log(`[host] kw network: ${KW_NETWORK} (TCP) through kwnode ${node.name}`);
	return true;
}

/** Names the nodes' addresses in the guest's /etc/hosts and lists those with Docker in DOCKER_NODES (as root, once kwtty answers). */
export async function nameNodes(guest: NodeGuest, nodes: NamedNode[], log: (msg: string) => void): Promise<void> {
	const ok: (NamedNode & { hasDocker: boolean })[] = [];
	for (const n of nodes) {
		const hasDocker = await n.docker;
		if (HOST_NAME.test(n.name)) ok.push({ ...n, hasDocker });
		else log(`[host] kwnode ${n.name}: at ${n.address}, unnamed (not a host name)`);
	}
	const hosts = ok.map((n) => `'${n.address} ${n.name} # kwnode'`).join(" ");
	const docker = ok.filter((n) => n.hasDocker).map((n) => `'${n.name} ${n.address}'`).join(" ");
	const script = `touch /etc/hosts && sed -i '/ # kwnode$/d' /etc/hosts && ${hosts ? `printf '%s\\n' ${hosts} >> /etc/hosts && ` : ""}`
		+ (docker ? `printf '%s\\n' ${docker} > ${DOCKER_NODES}` : `rm -f ${DOCKER_NODES}`);
	try {
		const r = await guest.exec("sh", ["-c", script], { user: "root" });
		if (r.exitCode !== 0) throw new Error(String(r.stderr).trim() || `exit ${r.exitCode}`);
	} catch (e) {
		log(`[host] kwnode addresses: ${(e as Error).message}`);
		return;
	}
	for (const n of ok.filter((x) => x.hasDocker)) {
		n.service.onLease((id) => void guest.exec("sh", ["-c", `mkdir -p ${DOCKER_LEASES} && echo ${id} > ${DOCKER_LEASES}/${n.name}`], { user: "root" })
			.catch((e: Error) => log(`[host] kwnode ${n.name}: its lease for docker: ${e.message}`)));
	}
	for (const n of ok) {
		log(n.hasDocker ? `[host] docker: kwnode ${n.name}'s at ${n.name} (${n.address}:${DOCKER_PORT}; docker context use ${n.name}), its ports at ${n.name}:PORT`
			: `[host] kwnode ${n.name}: its ports at ${n.name}:PORT (${n.address})`);
	}
}
