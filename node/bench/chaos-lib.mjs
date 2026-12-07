// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The fault injection harness's plumbing (node/bench/chaos.mjs; README.md
// in this directory, Reliability): test kwnodes and a test kwhead of its
// own on the servers, beside the deployed ones (other ports, other
// tokens, other state), the faults (kill -9, an iptables partition of a
// node's port, netem on its port alone), guests booted by js/cli.ts with a
// script, and the servers' leftovers (processes, containers). Tokens live
// in STATE (mode 600) and in the servers' /root/kwtest; nothing here
// prints them.

import { spawn, execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const STATE = "/tmp/kwchaos";
const REMOTE = "/root/kwtest";
const TOOLCHAIN = "/root/unkernel/vendor/toolchain/node-v24.23.0-linux-x64/bin";

/** The test nodes: the deployed config with another port, name and token. */
export const NODES = {
	power: { host: "power-gpu", ip: "100.120.65.76", port: 7472, name: "t-power", bin: "/root/kwtest-kwnode", iface: "tailscale0" },
	ipseity: { host: "ipseity", ip: "100.93.67.108", port: 7471, name: "t-ipseity", bin: "/root/unkernel-final/zig-out/bin/kwnode", iface: "tailscale0" },
};
// KWCHAOS_HEAD=local: the head's code from this checkout (syncHead() copies it to /root/kwtest/app), else the server's tree.
export const HEAD = { host: "ipseity", ip: "100.93.67.108", port: 7475, dir: `${REMOTE}/head`,
	code: process.env.KWCHAOS_HEAD === "local" ? `${REMOTE}/app/node/head/kwhead.ts` : "/root/unkernel-final/node/head/kwhead.ts" };

/** This checkout's node/head and js/core in /root/kwtest/app on the head's server. */
export async function syncHead() {
	await new Promise((res, rej) => {
		const c = spawn("sh", ["-c", `COPYFILE_DISABLE=1 tar --no-xattrs -C '${ROOT}' -czf - node/head js/core | ssh -o ControlPath=${STATE}/ssh-%h ${HEAD.host} 'rm -rf ${REMOTE}/app && mkdir -p ${REMOTE}/app && tar -C ${REMOTE}/app -xzf - && echo {\\"type\\":\\"module\\"} > ${REMOTE}/app/package.json'`], { stdio: "inherit" });
		c.on("exit", (code) => (code ? rej(new Error(`sync: exit ${code}`)) : res()));
	});
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Date.now();
export const iso = () => new Date().toISOString();

/** A command on a server (one SSH master per host), its stdout; throws with stderr on a non-zero exit unless `ok`. */
export function ssh(host, cmd, { input, timeout = 120000, ok = false } = {}) {
	return new Promise((resolve, reject) => {
		const p = execFile("ssh", ["-o", "ControlMaster=auto", "-o", `ControlPath=${STATE}/ssh-%h`, "-o", "ControlPersist=1800",
			"-o", "ServerAliveInterval=10", "-o", "ConnectTimeout=15", host, cmd], { timeout, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
			if (err && !ok) reject(new Error(`ssh ${host}: ${cmd.slice(0, 120)}: ${String(stderr).trim() || err.message}`));
			else resolve(String(stdout));
		});
		if (input !== undefined) p.stdin.end(input);
	});
}

function secret(name) {
	const f = join(STATE, name);
	if (!existsSync(f)) writeFileSync(f, randomBytes(18).toString("base64url"), { mode: 0o600 });
	return readFileSync(f, "utf8").trim();
}
export const nodeUrl = (n) => `ws://${NODES[n].ip}:${NODES[n].port}/#token=${secret(`token-${n}`)}`;
export const headUrl = () => `ws://${HEAD.ip}:${HEAD.port}/#token=${secret("token-head")}`;
export const headUrlFile = () => join(STATE, "head-url");

/** Writes the configs on the servers (the deployed kwnode.toml with listen, name and token changed), copies the binary to power-gpu. */
export async function setup(log = console.log) {
	mkdirSync(STATE, { recursive: true, mode: 0o700 });
	for (const [k, n] of Object.entries(NODES)) {
		const tok = secret(`token-${k}`);
		await ssh(n.host, `mkdir -p ${REMOTE} && chmod 700 ${REMOTE} && sed -E -e 's/^listen *=.*/listen = "${n.ip}:${n.port}"/' -e 's/^name *=.*/name = "${n.name}"/' -e 's/^token *=.*/token = "'"$(cat)"'"/' /root/kwnode/kwnode.toml > ${REMOTE}/kwnode.toml && chmod 600 ${REMOTE}/kwnode.toml && grep -c '^token = ' ${REMOTE}/kwnode.toml`, { input: tok });
	}
	if (!(await ssh("power-gpu", `test -x ${NODES.power.bin} && sha256sum < ${NODES.power.bin}`, { ok: true })).trim() ||
		(await ssh("power-gpu", `sha256sum < ${NODES.power.bin}`)).split(" ")[0] !== (await ssh("ipseity", `sha256sum < ${NODES.ipseity.bin}`)).split(" ")[0]) {
		log("copying kwnode to power-gpu");
		await new Promise((res, rej) => {
			const c = spawn("sh", ["-c", `ssh -o ControlPath=${STATE}/ssh-%h ipseity 'cat ${NODES.ipseity.bin}' | ssh -o ControlPath=${STATE}/ssh-%h power-gpu 'cat > ${NODES.power.bin}.new && chmod 755 ${NODES.power.bin}.new && mv ${NODES.power.bin}.new ${NODES.power.bin}'`], { stdio: "inherit" });
			c.on("exit", (code) => (code ? rej(new Error(`copy: exit ${code}`)) : res()));
		});
	}
	const head = [`# the chaos harness's test head (node/bench/chaos.mjs)`, `name = "kwhead-test"`, `listen = "${HEAD.ip}:${HEAD.port}"`,
		`token = "${secret("token-head")}"`, `allow_origins = ["http://localhost:8080"]`, `ring = "1M"`, `state = "${HEAD.dir}/state.json"`, "",
		`[[node]]`, `name = "${NODES.power.name}"`, `url = "${nodeUrl("power")}"`, `labels = ["gpu=rtx4090", "site=lan"]`, "",
		`[[node]]`, `name = "${NODES.ipseity.name}"`, `url = "${nodeUrl("ipseity")}"`, `labels = ["site=dc"]`, ""].join("\n");
	await ssh(HEAD.host, `mkdir -p ${HEAD.dir} && umask 077 && cat > ${HEAD.dir}/kwhead.toml`, { input: head });
	writeFileSync(headUrlFile(), headUrl() + "\n", { mode: 0o600 });
}

// --- processes ----------------------------------------------------------------------

const NODE_MATCH = `${REMOTE}/kwnode.toml`;
const HEAD_MATCH = `${HEAD.dir}/kwhead.toml`;

/** pids of the test kwnode on `n` (never the deployed one: matched by its config's path). */
export async function nodePids(n) {
	// "[-]-config": the pattern does not match the shell that runs pgrep.
	return (await ssh(NODES[n].host, `pgrep -f -- '[-]-config ${NODE_MATCH}' || true`)).split(/\s+/).filter(Boolean).map(Number);
}
export async function headPids() {
	return (await ssh(HEAD.host, `pgrep -f -- 'kwhead[.]ts --config ${HEAD_MATCH}' || true`)).split(/\s+/).filter(Boolean).map(Number);
}

async function waitListen(host, ip, port, up, ms = 15000) {
	const t0 = now();
	while (now() - t0 < ms) {
		const l = (await ssh(host, `ss -Hltn 'sport = :${port}' | grep -c '${ip}:${port}' || true`)).trim() !== "0";
		if (l === up) return now() - t0;
		await sleep(100);
	}
	throw new Error(`${host}:${port} ${up ? "not listening" : "still listening"} after ${ms} ms`);
}

/** `props`: more unit properties, e.g. ["MemoryMax=3G"] (the EXEC programs are in the unit's cgroup too). */
export async function startNode(n, props = []) {
	const d = NODES[n];
	if ((await nodePids(n)).length) return;
	const extra = props.map((p) => `-p ${p}`).join(" ");
	// A transient system unit: a process started from an SSH login dies with the login's session (2026-12-07, power-gpu, setsid or not).
	await ssh(d.host, `systemctl reset-failed kwchaos-node 2>/dev/null; systemd-run --quiet --collect --unit kwchaos-node ${extra} -p WorkingDirectory=${REMOTE} -p StandardOutput=append:${REMOTE}/kwnode.log -p StandardError=append:${REMOTE}/kwnode.log ${d.bin} --config ${NODE_MATCH}`);
	await waitListen(d.host, d.ip, d.port, true);
}
/** kill -9 the test kwnode; resolves with the time it took to be gone. */
export async function killNode(n, sig = "KILL") {
	const pids = await nodePids(n);
	if (!pids.length) throw new Error(`no test kwnode on ${n}`);
	const t = now();
	await ssh(NODES[n].host, `kill -${sig} ${pids.join(" ")}`);
	return t;
}
export async function stopNode(n) {
	const pids = await nodePids(n);
	if (pids.length) await ssh(NODES[n].host, `kill -9 ${pids.join(" ")}; sleep 0.3`);
	await waitListen(NODES[n].host, NODES[n].ip, NODES[n].port, false).catch(() => {});
}

export async function startHead() {
	if ((await headPids()).length) return;
	await ssh(HEAD.host, `systemctl reset-failed kwchaos-head 2>/dev/null; systemd-run --quiet --collect --unit kwchaos-head -p WorkingDirectory=${HEAD.dir} -p StandardOutput=append:${HEAD.dir}/kwhead.log -p StandardError=append:${HEAD.dir}/kwhead.log ${TOOLCHAIN}/node ${HEAD.code} --config ${HEAD_MATCH}`);
	await waitListen(HEAD.host, HEAD.ip, HEAD.port, true, 20000);
}
export async function killHead(sig = "KILL") {
	const pids = await headPids();
	if (!pids.length) throw new Error("no test kwhead");
	const t = now();
	await ssh(HEAD.host, `kill -${sig} ${pids.join(" ")}`);
	return t;
}
export async function stopHead() {
	const pids = await headPids();
	if (pids.length) await ssh(HEAD.host, `kill -9 ${pids.join(" ")}; sleep 0.3`);
}

// --- network faults (rules carry the comment "kwchaos"; a timer on the server removes them anyway) ---

const COMMENT = "kwchaos";
/** Drops the node's port both ways (its clients' and the head's traffic) for `secs`, or until heal(). */
export async function partition(n, secs) {
	const d = NODES[n];
	const rules = [`INPUT -p tcp --dport ${d.port} -m comment --comment ${COMMENT} -j DROP`, `OUTPUT -p tcp --sport ${d.port} -m comment --comment ${COMMENT} -j DROP`];
	const add = rules.map((r) => `iptables -I ${r}`).join(" && ");
	const del = rules.map((r) => `iptables -D ${r} 2>/dev/null`).join("; ");
	// The safety net: removed 30 s after the planned end even if this harness dies.
	await ssh(d.host, `${add} && systemd-run --quiet --collect --on-active=${secs + 30} sh -c '${del}' && echo ok`);
	return now();
}
export async function heal(n) {
	await ssh(NODES[n].host, `while iptables -S | grep -q '${COMMENT}'; do iptables -S | grep '${COMMENT}' | sed 's/^-A/-D/' | while read -r r; do eval iptables $r; done; done; echo ok`);
	return now();
}
/** netem on the node's port alone (band 4 of a prio qdisc that the rest never uses), egress: delay and loss of what the node sends. */
export async function netem(n, spec) {
	const d = NODES[n];
	await ssh(d.host, `tc qdisc del dev ${d.iface} root 2>/dev/null; tc qdisc add dev ${d.iface} root handle 1: prio bands 4 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1 && ` +
		`tc qdisc add dev ${d.iface} parent 1:4 handle 40: netem ${spec} && ` +
		`tc filter add dev ${d.iface} parent 1:0 protocol ip prio 1 u32 match ip sport ${d.port} 0xffff flowid 1:4 && ` +
		`systemd-run --quiet --collect --on-active=900 sh -c 'tc qdisc show dev ${d.iface} | grep -q netem && tc qdisc del dev ${d.iface} root' && echo ok`);
}
export async function unNetem(n) {
	const d = NODES[n];
	await ssh(d.host, `tc qdisc show dev ${d.iface} | grep -q 'netem' && tc qdisc del dev ${d.iface} root; tc qdisc show dev ${d.iface} | head -1`);
}

// --- what is left on a server -------------------------------------------------------

/**
 * The machine's processes as a tree: each of kwuser's (EXEC programs and
 * what they started) classed by its ancestors: "test" (under the test
 * kwnode), "deployed" (under another kwnode), "probe" (a head's probe
 * loop and its children), "orphan" (no kwnode above it: it outlived its
 * stream). Also the bwrap sandboxes, and processes matching `extra`
 * (e.g. vkcube, Xvfb) whatever their user.
 */
export async function procTree(n, extra = /\b(vkcube|Xvfb|ffmpeg|kwapp)\b/) {
	const out = await ssh(NODES[n].host, "ps -eo pid=,ppid=,user:16=,etimes=,stat=,args=", { ok: true });
	const ps = new Map();
	for (const l of out.split("\n")) {
		const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(.*)$/);
		if (m) ps.set(+m[1], { pid: +m[1], ppid: +m[2], user: m[3], etimes: +m[4], stat: m[5], args: m[6] });
	}
	const klass = (p) => {
		for (let q = p, i = 0; q && i < 64; q = ps.get(q.ppid), i++) {
			if (/^sh -c while :; do/.test(q.args)) return "probe";
			if (/kwnode --config|kwtest-kwnode/.test(q.args)) return q.args.includes(NODE_MATCH) ? "test" : "deployed";
			if (q.pid === 1) break;
		}
		return "orphan";
	};
	const rows = [];
	for (const p of ps.values()) {
		if (p.user === "kwuser" || (extra && extra.test(p.args) && !/\bps -eo\b/.test(p.args))) rows.push({ ...p, class: klass(p) });
	}
	return rows;
}

/** A daemon's resident memory (KiB), threads and descriptors: [rss, threads, fds]. */
export async function procStats(host, pid) {
	const out = await ssh(host, `awk '/^VmRSS/ {r=$2} /^Threads/ {t=$2} END {print r, t}' /proc/${pid}/status; ls /proc/${pid}/fd | wc -l`, { ok: true });
	const [rt, fds] = out.trim().split("\n");
	const [rss, threads] = (rt ?? "").split(" ").map(Number);
	return { rss, threads, fds: Number(fds) };
}

/** Containers whose name starts with kwchaos (the harness's). */
export async function chaosContainers(n) {
	return (await ssh(NODES[n].host, "docker ps -a --filter name=kwchaos --format '{{.Names}} {{.Status}}'", { ok: true })).split("\n").filter(Boolean);
}

// --- guests ---------------------------------------------------------------------------

/**
 * Boots a Debian guest on this Mac with the test head (its nodes), runs
 * `script` as root once /kw is mounted and the nodes' commands are there,
 * and powers off. Each output line goes to `onLine(line, ms)` (ms since
 * the spawn); markers the script prints are lines starting "@@ ".
 * Resolves with { code, lines, ms, killed } once the CLI exits or `timeout`
 * passes (then it is killed: killed true).
 */
let guestSeq = 0;
export function guest(script, { timeout = 600, cpus = 2, mem, nodeCores = 1, data, nodes, onLine = () => {}, extra = [] } = {}) {
	// The script reaches the guest over 9p: a long --input typed at boot stalled 2 boots of 2 in kwblk's probe (2026-12-07).
	const dir = join(STATE, "guest", `${process.pid}-${guestSeq++}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "c.sh"), script);
	// Wait until /kw and the head's kwrun are there (they come after kwtty answers).
	const wait = `for i in $(seq 120); do mountpoint -q /kw && command -v kwrun >/dev/null && break; sleep 1; done`;
	const input = ["sleep 2", "stty -echo", wait, "cp /chaos/c.sh /tmp/c.sh; bash /tmp/c.sh 2>&1; echo '@@ SCRIPT-END'; poweroff -f", ""].join("\n");
	// `nodes` (names of NODES): straight to those nodes, without the head (the guest's kwrun is then the direct one).
	const to = nodes ? nodes.flatMap((n) => ["--node", nodeUrl(n)]) : ["--head", readFileSync(headUrlFile(), "utf8").trim()];
	const args = [join(ROOT, "js/cli.ts"), "--distro", "debian", "--cpus", String(cpus), "--user", "root", ...to,
		"--node-cores", String(nodeCores), ...(mem ? ["--mem", String(mem)] : []), ...(data ? ["--data", data] : []), "--mount", `${dir}:/chaos:ro`, ...extra, "--input", input];
	const t0 = now();
	const p = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
	// The first 5000 lines and the last 20000 (a guest whose swap went prints I/O errors without end); markers all.
	const lines = [], markers = [];
	let dropped = 0;
	let killed = false;
	const take = (s) => {
		let buf = "";
		s.setEncoding("utf8");
		s.on("data", (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const l = buf.slice(0, i).replace(/\r$/, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
				buf = buf.slice(i + 1);
				if (/token=/.test(l)) continue;
				const ms = now() - t0;
				lines.push([ms, l]);
				if (l.startsWith("@@ ")) markers.push([ms, l]);
				if (lines.length > 30000) {
					lines.splice(5000, 5000, [ms, `[chaos: ${(dropped += 5000)} lines dropped so far]`]);
				}
				onLine(l, ms);
			}
		});
	};
	take(p.stdout);
	take(p.stderr);
	const timer = setTimeout(() => {
		killed = true;
		p.kill("SIGKILL");
	}, timeout * 1000);
	const done = new Promise((r) => p.on("exit", (code, sig) => {
		clearTimeout(timer);
		r({ code: code ?? sig, lines, markers, ms: now() - t0, killed });
	}));
	return { proc: p, done, t0, lines, markers };
}

/** Resolves when `pred(line)` matches a line of guest `g` (after `since` ms), with that line's time; rejects after `ms`. */
export function waitLine(g, pred, ms = 300000, since = 0) {
	return new Promise((resolve, reject) => {
		const check = () => (g.markers.find(([t, l]) => t >= since && pred(l)) ?? g.lines.find(([t, l]) => t >= since && pred(l)));
		const iv = setInterval(() => {
			const hit = check();
			if (hit) {
				clearInterval(iv);
				clearTimeout(to);
				resolve(hit);
			}
		}, 50);
		const to = setTimeout(() => {
			clearInterval(iv);
			reject(new Error(`no line matching ${pred} within ${ms} ms`));
		}, ms);
	});
}

/** Appends a JSON line to the results file of this run. */
export function record(file, obj) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify({ at: iso(), ...obj }) + "\n", { flag: "a" });
}
