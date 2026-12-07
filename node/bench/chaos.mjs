// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Fault injection against kwnode, kwhead and the guest (README.md in this
// directory, Reliability). Its own test kwnodes (ipseity :7471,
// power-gpu :7472) and test kwhead (ipseity :7475) run beside the
// deployed ones: other ports, tokens and state (chaos-lib.mjs). Run from
// a checkout on a machine that reaches both servers by `ssh ipseity`,
// `ssh power-gpu` (root) and over the tailnet, with Node 24.
//
//   node node/bench/chaos.mjs setup | status | teardown
//   node node/bench/chaos.mjs node --fault kill|part10|part60|netem --target power|ipseity [--reps N] [--guests K]
//   node node/bench/chaos.mjs head [--reps N]          (c) kwhead kill -9 under supervised programs
//   node node/bench/chaos.mjs vanish [--reps N]        (d) the client killed mid kwrun, docker attach, kwapp
//   node node/bench/chaos.mjs exhaust                  (e) 1000 kwrun, 100 service streams, EXEC out of memory
//   node node/bench/chaos.mjs soak [--minutes 120]     (f) mixed workload, leak and correctness counters
//
// Results: one JSON line per run in /tmp/kwchaos/results/<scenario>.jsonl,
// a summary on stdout.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as L from "./chaos-lib.mjs";
import { KwHead } from "../../js/core/kwhead.ts";

const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const RESULTS = join(L.STATE, "results");
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...a);
/** Keeps a guest's whole output (tokens never reach `lines`). */
function keepLog(name, lines) {
	mkdirSync(join(RESULTS, "logs"), { recursive: true });
	const f = join(RESULTS, "logs", `${name}.log`);
	writeFileSync(f, lines.map(([ms, l]) => `${String(ms).padStart(7)} ${l}`).join("\n") + "\n");
	return f;
}

/** Both test nodes and the head up, no fault left; resolves once the head sees both nodes up. */
async function ready() {
	for (const n of Object.keys(L.NODES)) {
		await L.heal(n);
		await L.unNetem(n);
		await L.startNode(n);
	}
	await L.startHead();
	const t0 = L.now();
	for (;;) {
		try {
			const h = await KwHead.connect(L.headUrl(), { client: "chaos", timeout: 5000 });
			const nodes = await h.nodes();
			h.close();
			if (nodes.every((n) => n.up)) return;
		} catch {}
		if (L.now() - t0 > 60000) throw new Error("the head does not see both test nodes up");
		await L.sleep(1000);
	}
}

// --- (a), (b): a node killed or cut off while a guest uses it ----------------------------------

const TARGET = {
	power: { NODE: "t-power", OTHER: "t-ipseity", CPU: 2, SWAP: "wdb", OTHER_SWAP: "wdc", GPU: 1, WORK: "cpu kwrun docker nfs gpu smi" },
	ipseity: { NODE: "t-ipseity", OTHER: "t-power", CPU: 3, SWAP: "wdc", OTHER_SWAP: "wdb", GPU: 0, WORK: "cpu kwrun docker" },
};
const FAULTS = {
	kill: { p1: 50, async run(n) {
		const t = await L.killNode(n);
		await L.sleep(10000);
		await L.startNode(n);
		return { fault: t, back: L.now() };
	} },
	part10: { p1: 60, async run(n) {
		const t = await L.partition(n, 10);
		await L.sleep(10000);
		return { fault: t, back: await L.heal(n) };
	} },
	part60: { p1: 110, async run(n) {
		const t = await L.partition(n, 60);
		await L.sleep(60000);
		return { fault: t, back: await L.heal(n) };
	} },
	netem: { p1: 70, async run(n) {
		await L.netem(n, "delay 100ms 20ms loss 5%");
		const t = L.now();
		await L.sleep(60000);
		await L.unNetem(n);
		return { fault: t, back: L.now() };
	} },
};

function parseGuest(lines, t0, tf) {
	const at = (ms) => t0 + ms - tf;
	const w = {}, r = {};
	let ready, swaps, dmesg;
	for (const [ms, l] of lines) {
		let m;
		if (l.startsWith("@@ READY")) ready = { t: at(ms), l: l.slice(9) };
		else if (l.startsWith("@@ SWAPS")) swaps = l.slice(9);
		else if (l.startsWith("@@ DMESG")) dmesg = l.slice(9);
		else if ((m = l.match(/^@@ W (\S+) (FAIL|OK|HUNG)(.*)$/))) w[m[1]] = { what: m[2], t: at(ms), info: m[3].trim().slice(0, 300) };
		else if ((m = l.match(/^@@ R (\S+) (?:rc=(\d+) ms=(\d+)|(HUNG))(.*)$/))) r[m[1]] = m[4] ? { hung: true, info: m[5].trim() } : { rc: +m[2], ms: +m[3], info: m[5].trim().slice(0, 200) };
	}
	return { ready, swaps, w, r, dmesg };
}

/** Keeps the test head's log lines since `since` (ISO time; its lines start with one). */
async function headLog(name, since) {
	const out = await L.ssh(L.HEAD.host, `awk -v s='${since}' '$1 >= s' ${L.HEAD.dir}/kwhead.log | grep -v -e 'token=' -e 'url:'`, { ok: true });
	keepLog(`${name}-head-${since.slice(0, 19)}`, out.split("\n").map((l) => [0, l]));
	return out;
}

async function nodeFault() {
	const fault = opt("fault", "kill"), target = opt("target", "power");
	const reps = Number(opt("reps", 3)), k = Number(opt("guests", 1));
	// --work swap: the swap hog alone (memory pressure: the guest's own pages go to the node too).
	const work = opt("work");
	const F = FAULTS[fault], T = { ...TARGET[target], ...(work ? { WORK: work.replace(/,/g, " ") } : {}) };
	const file = join(RESULTS, `node-${fault}-${target}${work ? `-${work.replace(/,/g, "+")}` : ""}.jsonl`);
	const script = Object.entries({ ...T, P1: F.p1 }).map(([a, b]) => `${a}=${JSON.stringify(String(b))}`).join("\n") + "\n" +
		readFileSync(join(L.ROOT, "node/bench/chaos-guest.sh"), "utf8");
	for (let rep = 1; rep <= reps; rep++) {
		await ready();
		const since = L.iso();
		log(`${fault} ${target} rep ${rep}/${reps}: ${k} guest(s)`);
		const gs = Array.from({ length: k }, () => L.guest(script, { timeout: F.p1 + 400, mem: 512 }));
		try {
			await Promise.all(gs.map((g) => L.waitLine(g, (l) => l.startsWith("@@ READY"), 300000)));
		} catch (e) {
			for (const g of gs) g.proc.kill("SIGKILL");
			log("no READY:", e.message, gs.map((g, i) => keepLog(`node-${fault}-${target}-${L.iso()}-${i}`, g.lines)));
			L.record(file, { fault, target, rep, error: "no READY" });
			continue;
		}
		await L.sleep(3000);
		const f = await F.run(target);
		log(`fault at +0, back at +${f.back - f.fault} ms`);
		const res = await Promise.all(gs.map((g) => g.done));
		// What the node holds 30 s after the guests went (their connections closed).
		await L.sleep(30000);
		const procs = (await L.procTree(target)).filter((p) => p.class === "test" || p.class === "orphan");
		const containers = await L.chaosContainers(target);
		await headLog(`node-${fault}-${target}-${rep}`, since);
		for (const [i, g] of gs.entries()) {
			const p = parseGuest(res[i].markers, g.t0, f.fault);
			const rec = { fault, target, rep, guest: i, backMs: f.back - f.fault, exit: res[i].code, killed: res[i].killed, ...p,
				leftover: { procs: procs.map((x) => `${x.class} ${x.etimes}s ${x.args.slice(0, 80)}`), containers } };
			rec.log = keepLog(`node-${fault}-${target}-${rep}-${i}-${L.iso().slice(0, 19)}`, res[i].lines);
			L.record(file, rec);
			const s = Object.entries(p.w).map(([n, x]) => `${n}:${x.what}${x.what === "FAIL" ? `@${(x.t / 1000).toFixed(1)}s` : ""}`).join(" ");
			const rr = Object.entries(p.r).map(([n, x]) => `${n}:${x.hung ? "HUNG" : x.rc}`).join(" ");
			log(`  guest ${i}: exit ${res[i].code}${res[i].killed ? " (killed: timeout)" : ""} | phase1 ${s} | recovery ${rr} | left ${procs.length} procs ${containers.length} containers`);
			if (!res[i].markers.some(([, l]) => l.startsWith("@@ DONE"))) log("  tail:", res[i].lines.slice(-12).map((x) => x[1]).join("\n    "));
		}
	}
}

// --- (c): kwhead killed under detached and supervised programs ----------------------------------

const PATH_ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };

/** Connects to the test head, retrying for `ms`. */
async function headConnect(ms = 30000) {
	const t0 = L.now();
	for (;;) {
		try {
			return await KwHead.connect(L.headUrl(), { client: "chaos", timeout: 5000 });
		} catch (e) {
			if (L.now() - t0 > ms) throw e;
			await L.sleep(200);
		}
	}
}

/** Counts each marker's live program (its `sh -c ... MARKER` process) on both nodes, every 250 ms, until stop(). */
function sampler(markers) {
	const max = Object.fromEntries(markers.map((m) => [m, 0]));
	const series = [];
	let on = true;
	const done = (async () => {
		while (on) {
			const t = L.now();
			const rows = (await Promise.all(Object.keys(L.NODES).map((n) => L.procTree(n, null).catch(() => [])))).flat();
			const count = Object.fromEntries(markers.map((m) => [m, rows.filter((p) => p.args.startsWith("sh -c") && p.args.endsWith(m)).length]));
			for (const m of markers) max[m] = Math.max(max[m], count[m]);
			series.push([t, count]);
			await L.sleep(250);
		}
	})();
	return { max, series, stop: async () => ((on = false), await done) };
}

async function headKill() {
	const reps = Number(opt("reps", 6));
	const downs = (opt("down", "0.5,3,10")).split(",").map(Number);
	const file = join(RESULTS, "head-kill.jsonl");
	for (let rep = 1; rep <= reps; rep++) {
		await ready();
		const down = downs[(rep - 1) % downs.length];
		const tag = `${process.pid}-${rep}`;
		const M = (k) => `kwchaos-${k}-${tag}`;
		const h = await headConnect();
		const mk = (kind, script, extra) => h.start({ argv: ["sh", "-c", script, M(kind)], env: PATH_ENV, cwd: "/kw", ...extra }).then((s) => s.program);
		const progs = {
			always: await mk("always", "echo run; while :; do sleep 1; done", { restart: "always" }),
			hup: await mk("hup", "trap '' HUP; echo run; while :; do sleep 1; done", { restart: "always", node: "t-ipseity" }),
			onfail: await mk("onfail", "echo run; sleep 4; exit 7", { restart: "on-failure", node: "t-power" }),
			plain: await mk("plain", "while :; do sleep 1; done", { detach: true }),
		};
		await L.sleep(3000);
		const before = Object.fromEntries((await h.ps()).filter((p) => Object.values(progs).some((q) => q.id === p.id)).map((p) => [p.id, p]));
		const maxId = Math.max(...(await h.ps()).map((p) => p.id));
		const s = sampler(Object.keys(progs).map(M));
		// Short programs started meanwhile: the registry changes (and is written) up to the kill.
		let churn = true, churned = 0;
		const churnP = (async () => {
			while (churn) {
				await h.start({ argv: ["true"], env: PATH_ENV, cwd: "/kw" }).then(() => churned++, () => {});
				await L.sleep(30);
			}
		})();
		await L.sleep(500 + Math.random() * 1500);
		const tKill = await L.killHead();
		churn = false;
		await churnP;
		h.close();
		await L.sleep(down * 1000);
		await L.startHead();
		const tUp = L.now();
		const h2 = await headConnect();
		// Until the supervised ones run again (on-failure's own cycle aside) and the plain one is lost.
		const back = {};
		let ps;
		for (const t0 = L.now(); L.now() - t0 < 60000;) {
			ps = await h2.ps();
			for (const [k, p] of Object.entries(progs)) {
				const q = ps.find((x) => x.id === p.id);
				if (!back[k] && q && q.state === "running" && q.run > tKill) back[k] = q.run - tUp;
			}
			if (back.always !== undefined && back.hup !== undefined) break;
			await L.sleep(200);
		}
		await L.sleep(6000); // the hup program's old run gets SIGKILL 5 s after the head's connection closed
		await s.stop();
		const next = (await h2.start({ argv: ["true"], env: PATH_ENV, cwd: "/kw", detach: true })).program.id;
		const corrupt = (await L.ssh(L.HEAD.host, `ls ${L.HEAD.dir} | grep -c corrupt || true`)).trim();
		const att = await new Promise((resolve) => {
			let text = "";
			h2.attach(progs.always.id, { output: (_, d) => (text += new TextDecoder().decode(d)), done: () => {} }).then(() => setTimeout(() => resolve(text), 500), (e) => resolve(`error: ${e.message}`));
		});
		const final = Object.fromEntries(Object.entries(progs).map(([k, p]) => {
			const q = ps.find((x) => x.id === p.id);
			return [k, q ? { state: q.state, restarts: q.restarts, before: before[p.id]?.restarts, node: q.node } : "missing"];
		}));
		for (const p of Object.values(progs)) await h2.signal(p.id, 9).catch(() => {});
		await L.sleep(7000);
		const left = (await Promise.all(Object.keys(L.NODES).map((n) => L.procTree(n, null)))).flat().filter((p) => p.args.includes(`kwchaos-`) && p.args.includes(tag) && p.args.startsWith("sh -c"));
		h2.close();
		const dup = Object.entries(s.max).filter(([, v]) => v > 1).map(([m, v]) => `${m.split("-")[1]}=${v}`);
		const rec = { rep, down, headUpMs: tUp - tKill, churned, back, final, maxConcurrent: s.max, duplicates: dup, idsContinue: next > maxId, next, maxId, corrupt: Number(corrupt), attach: att.slice(0, 200), leftAfterKill: left.length };
		L.record(file, rec);
		log(`head kill rep ${rep}: down ${down}s, up after ${tUp - tKill} ms; back ${JSON.stringify(back)}; final ${Object.entries(final).map(([k, v]) => `${k}:${v.state}/${v.restarts}`).join(" ")}; dup ${dup.join(",") || "none"}; ids continue ${next > maxId}; corrupt ${corrupt}; left ${left.length}`);
	}
}

// --- (d): the client vanishes ----------------------------------------------------------------------

/** Samples `match`ing processes (test kwnode's and orphans) and the GPU's compute apps on `n` every second until none is left or `ms`; [ms until gone (or null), the last rows]. */
async function untilGone(n, match, ms, t0 = L.now()) {
	let rows = [];
	while (L.now() - t0 < ms) {
		rows = (await L.procTree(n)).filter((p) => (p.class === "test" || p.class === "orphan") && match(p));
		if (!rows.length) return [L.now() - t0, []];
		await L.sleep(1000);
	}
	return [null, rows.map((p) => `${p.class} ${p.stat} ${p.etimes}s ${p.args.slice(0, 60)}`)];
}

const APP_RE = /\b(vkcube|Xvfb|ffmpeg|kwapp)\b/;
const VANISH_GUEST = String.raw`
T=$1
docker --context t-power pull -q alpine >/dev/null 2>&1
kwrun -n --on t-power sh -c 'while :; do sleep 1; done' kwchaos-d-kwrun-$T &
kwrun -n --on t-power sh -c 'trap "" HUP; while :; do sleep 1; done' kwchaos-d-kwrunhup-$T &
docker --context t-power run --name kwchaos-d-att-$T alpine sleep 600 > /dev/null 2>&1 &
docker --context t-power run --rm --name kwchaos-d-rm-$T alpine sleep 600 > /dev/null 2>&1 &
sleep 100000 | docker --context t-power run -i --rm --name kwchaos-d-i-$T alpine sh -c 'cat > /dev/null' > /dev/null 2>&1 &
for i in $(seq 60); do [ "$(docker --context t-power ps -q --filter name=kwchaos-d- | wc -l)" -ge 3 ] && break; sleep 1; done
sleep 2
echo "@@ READY $(docker --context t-power ps --filter name=kwchaos-d- --format '{{.Names}}' | tr '\n' ' ')"
sleep 600
`;

async function vanish() {
	const reps = Number(opt("reps", 3));
	const file = join(RESULTS, "vanish.jsonl");
	const only = opt("only", "guest,app").split(",");
	for (let rep = 1; rep <= reps; rep++) {
		await ready();
		// kwrun (through the head, and straight to the node) and docker attach: the guest's CLI killed.
		if (only.includes("guest")) for (const via of ["head", "direct"]) {
			const T = `${process.pid}${rep}${via[0]}`;
			const g = L.guest(`set -- ${T}\n${VANISH_GUEST}`, { timeout: 300, nodes: via === "direct" ? ["power", "ipseity"] : undefined, nodeCores: 0, cpus: 1 });
			try {
				await L.waitLine(g, (l) => l.startsWith("@@ READY"), 240000);
			} catch (e) {
				g.proc.kill("SIGKILL");
				log(`vanish ${via}: no READY`, keepLog(`vanish-${via}-${rep}`, g.lines));
				continue;
			}
			await L.sleep(2000);
			const t = L.now();
			g.proc.kill("SIGKILL");
			const [kwrunMs, kwrunLeft] = await untilGone("power", (p) => p.args.includes(`kwchaos-d-kwrun-${T}`), 30000, t);
			const [hupMs, hupLeft] = await untilGone("power", (p) => p.args.includes(`kwchaos-d-kwrunhup-${T}`), 30000, t);
			await L.sleep(Math.max(0, 30000 - (L.now() - t)));
			const containers = (await L.chaosContainers("power")).filter((c) => c.includes(T));
			L.record(file, { rep, what: `guest-${via}`, kwrunGoneMs: kwrunMs, kwrunLeft, hupGoneMs: hupMs, hupLeft, containersAfter30s: containers });
			log(`vanish guest (${via}) rep ${rep}: kwrun gone ${kwrunMs} ms, HUP-ignoring kwrun gone ${hupMs} ms; containers after 30 s: ${containers.join(", ") || "none"}`);
			await L.ssh("power-gpu", `docker rm -f $(docker ps -aq --filter name=${T}) >/dev/null 2>&1; true`);
		}
		// kwapp: the client killed, stopped, cut off; the node killed; the clean close as the baseline.
		if (only.includes("app")) for (const how of ["close", "kill9", "stop", "partition", "nodekill", "head-kill9"]) {
			await ready();
			const viaHead = how === "head-kill9";
			const c = (await import("node:child_process")).spawn(process.execPath, [join(L.ROOT, "node/bench/chaos-app.mjs"), viaHead ? "head" : "node", "--", "vkcube"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, KWAPP_DIR: "/kw/home/root/chaos/bin" } });
			c.stdin.end(viaHead ? L.headUrl() : L.nodeUrl("power"));
			const lines = [];
			c.stdout.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean)));
			c.stderr.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean).map((l) => `stderr: ${l}`)));
			const t0 = L.now();
			while (L.now() - t0 < 30000 && !lines.some((l) => /^FRAMES ([3-9]\d|\d{3,})/.test(l))) await L.sleep(200);
			const running = (await L.procTree("power")).filter((p) => APP_RE.test(p.args) && p.class !== "deployed").length;
			const t = L.now();
			let note = "";
			if (how === "close") c.kill("SIGTERM"); // the process ends: its socket closes (FIN), as a closed tab's
			else if (how === "kill9" || how === "head-kill9") c.kill("SIGKILL");
			else if (how === "stop") c.kill("SIGSTOP");
			else if (how === "partition") await L.partition("power", 90);
			else if (how === "nodekill") await L.killNode("power");
			const [goneMs, left] = await untilGone("power", (p) => APP_RE.test(p.args), how === "stop" ? 150000 : 90000, t);
			if (how === "stop") {
				note = `stopped client: ${goneMs === null ? "program alive after 150 s" : "gone"}`;
				c.kill("SIGKILL");
			}
			if (how === "partition") await L.heal("power");
			if (how === "nodekill") await L.startNode("power");
			c.kill("SIGKILL");
			const [afterMs, after] = goneMs === null ? await untilGone("power", (p) => APP_RE.test(p.args), 30000) : [0, []];
			const gpu = (await L.ssh("power-gpu", "nvidia-smi --query-compute-apps=pid,process_name --format=csv,noheader", { ok: true })).trim();
			L.record(file, { rep, what: `kwapp-${how}`, framesBefore: lines.filter((l) => l.startsWith("FRAMES")).pop(), runningBefore: running, goneMs, left, note, afterClientKilledMs: afterMs, after, gpuApps: gpu });
			log(`vanish kwapp ${how} rep ${rep}: ${running} app processes; gone after ${goneMs} ms${note ? ` (${note})` : ""}${goneMs === null ? `; after the client's SIGKILL: ${afterMs} ms` : ""}; left ${left.length + after.length}`);
		}
	}
}

// --- (e): resource exhaustion ----------------------------------------------------------------------

const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : null);

/** `n` programs started at once through the head by `clients` connections, each checked (its output is K*K). */
async function burst(n, clients) {
	const hs = await Promise.all(Array.from({ length: clients }, () => headConnect()));
	const errors = {}, lat = [];
	let ok = 0, wrong = 0;
	const t0 = L.now();
	await Promise.all(Array.from({ length: n }, async (_, k) => {
		const h = hs[k % clients];
		const ts = L.now();
		let out = "";
		try {
			const done = new Promise((resolve) => h.start({ argv: ["sh", "-c", `echo $((${k}*${k}))`], env: PATH_ENV, cwd: "/kw", stdin: false },
				{ output: (_, d) => (out += new TextDecoder().decode(d)), done: resolve }).catch(resolve));
			const r = await done;
			if (r instanceof Error) throw r;
			if (r.state !== "exited" || r.code !== 0) throw new Error(`${r.state} ${r.code ?? r.error ?? ""}`);
			if (out.trim() === String(k * k)) ok++;
			else wrong++;
			lat.push(L.now() - ts);
		} catch (e) {
			const m = e.message.replace(/\d+/g, "N");
			errors[m] = (errors[m] ?? 0) + 1;
		}
	}));
	for (const h of hs) h.close();
	return { n, clients, ok, wrong, errors, ms: L.now() - t0, p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: pct(lat, 1) };
}

const ECHO = "kwchaos-echo";
const ECHO_PORT = 17777;
async function echoServer(on) {
	if (!on) return L.ssh("power-gpu", `systemctl stop ${ECHO} 2>/dev/null; true`);
	await L.ssh("power-gpu", `systemctl stop ${ECHO} 2>/dev/null; systemctl reset-failed ${ECHO} 2>/dev/null; systemd-run --quiet --collect --unit ${ECHO} python3 -c "
import asyncio
async def h(r, w):
    while d := await r.read(65536):
        w.write(d); await w.drain()
    w.close()
async def m():
    s = await asyncio.start_server(h, '127.0.0.1', ${ECHO_PORT}, backlog=1024)
    await s.serve_forever()
asyncio.run(m())"; sleep 1`);
}

/** `n` SERVICE streams at once on one connection, each 20 chunks of 64 KiB echoed and compared. */
async function streams(n) {
	const { KwNode } = await import("../../js/core/kwnode.ts");
	const node = await KwNode.connect(L.nodeUrl("power"), { client: "chaos-streams" });
	await node.lease({ cores: 0 });
	const errors = {};
	let ok = 0;
	const t0 = L.now();
	await Promise.all(Array.from({ length: n }, async () => {
		try {
			const s = await node.openStream("service", `port:${ECHO_PORT}`);
			const w = s.writable.getWriter(), r = s.readable.getReader();
			const sent = new Uint8Array(20 << 16);
			for (let o = 0; o < sent.length; o += 65536) (await import("node:crypto")).randomFillSync(sent.subarray(o, o + 65536));
			const reading = (async () => {
				const got = new Uint8Array(sent.length);
				let at = 0;
				while (at < got.length) {
					const { value, done } = await r.read();
					if (done) throw new Error(`ended at ${at}`);
					got.set(value, at);
					at += value.length;
				}
				return got;
			})();
			for (let o = 0; o < sent.length; o += 65536) await w.write(sent.slice(o, o + 65536));
			const got = await reading;
			if (Buffer.compare(Buffer.from(got), Buffer.from(sent)) !== 0) throw new Error("echo differs");
			s.close();
			ok++;
		} catch (e) {
			errors[e.message] = (errors[e.message] ?? 0) + 1;
		}
	}));
	const ms = L.now() - t0;
	node.close();
	return { n, ok, errors, ms, mbps: Math.round((ok * 20 * 65536 * 2) / 1e6 / (ms / 1000)) };
}

async function nodeStat(n) {
	const [pid] = await L.nodePids(n);
	return pid ? L.procStats(L.NODES[n].host, pid) : null;
}

async function exhaust() {
	const file = join(RESULTS, "exhaust.jsonl");
	const only = opt("only", "burst,streams,guest,full,oom").split(",");
	await ready();
	if (only.includes("burst")) {
		for (const [n, clients] of [[1000, 20], [1000, 1]]) {
			const before = { power: await nodeStat("power"), ipseity: await nodeStat("ipseity") };
			const r = await burst(n, clients);
			await L.sleep(15000);
			const after = { power: await nodeStat("power"), ipseity: await nodeStat("ipseity") };
			const left = (await Promise.all(Object.keys(L.NODES).map((x) => L.procTree(x, null)))).flat().filter((p) => p.class === "test" || p.class === "orphan").length;
			L.record(file, { what: "kwrun-burst", ...r, before, after, leftProcs: left });
			log(`burst ${n} kwrun by ${clients} client(s): ok ${r.ok}, wrong ${r.wrong}, errors ${JSON.stringify(r.errors)}, ${r.ms} ms, latency p50 ${r.p50} p95 ${r.p95} max ${r.max}; node threads/fds before ${before.power?.threads}/${before.power?.fds} after ${after.power?.threads}/${after.power?.fds}; left ${left}`);
		}
	}
	if (only.includes("streams")) {
		await echoServer(true);
		for (const n of [100, 100, 300]) {
			const r = await streams(n);
			L.record(file, { what: "service-streams", ...r, after: await nodeStat("power") });
			log(`${n} service streams: ok ${r.ok}, errors ${JSON.stringify(r.errors)}, ${r.ms} ms, ${r.mbps} MB/s echoed`);
		}
	}
	if (only.includes("guest")) {
		// One guest: 1000 kwrun at once (one head connection: 64 requests in flight per client), 100 TCP connections to a node's port at once.
		if (!only.includes("streams")) await echoServer(true);
		const script = String.raw`
i=0; for k in $(seq 1000); do ( o=$(kwrun -n sh -c "echo \$(( $k * $k ))" 2>/tmp/e.$k); rc=$?; [ "$o" = "$((k*k))" ] && echo ok || echo "bad rc=$rc $(head -c 100 /tmp/e.$k)" ) > /tmp/r.$k & done; wait
echo "@@ KWRUN $(cat /tmp/r.* | sort | uniq -c | sort -rn | head -5 | tr -s ' ' | tr '\n' '|')"
rm -f /tmp/r.* /tmp/e.*
for k in $(seq 100); do ( head -c 65536 /dev/urandom > /tmp/s.$k; exec 3<>/dev/tcp/t-power/${ECHO_PORT} || { echo noconn > /tmp/r.$k; exit; }; cat /tmp/s.$k >&3 & head -c 65536 <&3 > /tmp/g.$k; cmp -s /tmp/s.$k /tmp/g.$k && echo ok > /tmp/r.$k || echo bad > /tmp/r.$k ) & done; wait
echo "@@ TCP $(cat /tmp/r.* | sort | uniq -c | tr -s ' ' | tr '\n' '|')"
`;
		const g = L.guest(script, { timeout: 900, mem: 1024, nodeCores: 0, cpus: 2 });
		const t0 = L.now();
		const r = await g.done;
		const k = r.markers.find(([, l]) => l.startsWith("@@ KWRUN"))?.[1], tcp = r.markers.find(([, l]) => l.startsWith("@@ TCP"))?.[1];
		keepLog(`exhaust-guest-${L.iso().slice(0, 19)}`, r.lines);
		L.record(file, { what: "guest-1000-kwrun-100-tcp", kwrun: k, tcp, exit: r.code, ms: L.now() - t0 });
		log(`guest: ${k} ; ${tcp} ; exit ${r.code} in ${L.now() - t0} ms`);
	}
	await echoServer(false);
	if (only.includes("full")) {
		// /kw full: a 64 MiB file system on power-gpu under the export's root, exported to loopback (kwnode's nfs) for this test only.
		const dir = "/srv/kw/.kwchaos-full";
		await L.ssh("power-gpu", `set -e; truncate -s 64M /root/kwtest/full.img; mkfs.ext4 -q -F /root/kwtest/full.img; mkdir -p ${dir}; mountpoint -q ${dir} || mount -o loop /root/kwtest/full.img ${dir}; chown 2900:2900 ${dir}; exportfs -o rw,no_subtree_check,all_squash,anonuid=2900,anongid=2900,insecure 127.0.0.1:${dir}`);
		try {
			const script = String.raw`
F=/kw/.kwchaos-full
ls -ld $F; df -h $F | tail -1
t0=$(date +%s%3N); dd if=/dev/zero of=$F/fill bs=1M conv=fsync > /tmp/dd.out 2>&1; echo "@@ DD rc=$? ms=$(( $(date +%s%3N) - t0 )) $(tail -2 /tmp/dd.out | tr '\n' '|')"
head -c 300000 /dev/urandom > $F/small 2>/tmp/e; r=$?; sync $F/small 2>>/tmp/e; echo "@@ SMALL rc=$r sync=$? $(head -c 120 /tmp/e | tr '\n' '|')"
echo x > /kw/home/root/chaos-full-check && cat /kw/home/root/chaos-full-check > /dev/null && rm /kw/home/root/chaos-full-check; echo "@@ OTHER rc=$?"
kwrun -n --on t-power sh -c 'head -c 300000 /dev/zero > /kw/.kwchaos-full/fromnode; echo rc=$?' > /tmp/k 2>&1; echo "@@ KWRUN kwrun=$? $(tr '\n' '|' < /tmp/k | head -c 160)"
rm -f $F/fill; sync; echo again > $F/small2 && cat $F/small2 > /dev/null; echo "@@ AFTER rc=$?"
rm -f $F/*
`;
			const r = await L.guest(script, { timeout: 300, nodeCores: 0, cpus: 1 }).done;
			const m = r.markers.map(([, l]) => l.slice(3));
			keepLog(`exhaust-full-${L.iso().slice(0, 19)}`, r.lines);
			L.record(file, { what: "kw-full", lines: m, exit: r.code });
			log(`/kw full: ${m.join(" | ")}`);
		} finally {
			await L.ssh("power-gpu", `exportfs -u 127.0.0.1:${dir}; sleep 1; umount ${dir} || umount -l ${dir}; rmdir ${dir}; rm -f /root/kwtest/full.img`, { ok: true });
		}
	}
	if (only.includes("oom")) {
		// EXEC programs have no memory limit of their own; here the test node's unit gets one (MemoryMax), so the OOM killer acts in its cgroup, not the shared machine's.
		await L.stopNode("ipseity");
		// OOMPolicy=continue: systemd's default (stop) would stop the whole unit, kwnode with it, when the kernel kills a program in it.
		await L.startNode("ipseity", ["MemoryMax=2G", "MemorySwapMax=0", "OOMPolicy=continue"]);
		await ready();
		const h = await headConnect();
		const run = (argv) => new Promise((resolve) => {
			let out = "";
			h.start({ node: "t-ipseity", argv, env: PATH_ENV, cwd: "/kw", stdin: false }, { output: (_, d) => (out += new TextDecoder().decode(d)), done: (r) => resolve({ r, out }) }).catch((e) => resolve({ r: e, out }));
		});
		const t0 = L.now();
		const big = await run(["perl", "-e", "$x = 'a' x (3 << 30); print length($x), qq(\\n)"]);
		const ms = L.now() - t0;
		const pidsAfter = await L.nodePids("ipseity");
		const next = await run(["sh", "-c", "echo still"]);
		const oom = (await L.ssh("ipseity", "journalctl -k --since '-3 min' --no-pager | grep -iE 'oom|killed process' | tail -3", { ok: true })).trim();
		h.close();
		const rec = { what: "exec-oom", program: big.r instanceof Error ? big.r.message : { state: big.r.state, code: big.r.code }, ms, nodeAlive: pidsAfter.length > 0, next: next.out.trim(), kernel: oom };
		L.record(file, rec);
		log(`EXEC OOM (MemoryMax=2G on the test unit): ${JSON.stringify(rec)}`);
		await L.stopNode("ipseity");
		await L.startNode("ipseity");
	}
}

// --- (f): soak ---------------------------------------------------------------------------------------

const SOAK_GUEST = String.raw`
DUR=$1; end=$(( $(date +%s) + DUR )); n=0
c() { local name=$1; shift; local t0=$(date +%s%3N) rc; "$@" > /tmp/c.out 2>&1; rc=$?; echo "@@ C $name $([ $rc = 0 ] && echo ok || echo "bad rc=$rc $(tail -c 120 /tmp/c.out | tr '\n' '|')") ms=$(( $(date +%s%3N) - t0 ))"; }
expect() { local want=$1 out; shift; out=$("$@") || return; [ "$out" = "$want" ]; }
REF=$(seq 1 3000 | sort -rn | md5sum)
nfs() { head -c 1048576 /dev/urandom > /tmp/n.src && dd if=/tmp/n.src of=/kw/home/root/chaos/soak.$ bs=256k conv=fsync status=none && echo 3 > /proc/sys/vm/drop_caches && cmp -s /tmp/n.src /kw/home/root/chaos/soak.$; }
hog() { taskset -c 0-1 perl -e 'my @a; for my $i (0..99) { $a[$i] = pack("N",$i) x (1<<20) } for (1..3000) { my $i = int(rand(100)); substr($a[$i], int(rand(1<<20))*4, 4) eq pack("N",$i) or die "bad $i\n" } print "ok\n"'; }
mkdir -p /kw/home/root/chaos
docker --context t-power pull -q alpine >/dev/null 2>&1; docker --context t-ipseity pull -q alpine >/dev/null 2>&1
while [ $(date +%s) -lt $end ]; do
	n=$((n+1))
	c kwrun-power expect 210 kwrun -n --on t-power sh -c 's=0; for i in $(seq 20); do s=$((s+i)); done; echo $s'
	c kwrun-ipseity expect 210 kwrun -n --on t-ipseity sh -c 's=0; for i in $(seq 20); do s=$((s+i)); done; echo $s'
	c kwrun-placed expect 4096 kwrun -n sh -c 'echo $((64*64))'
	c cpu-power expect "$REF" taskset -c 2 sh -c 'seq 1 3000 | sort -rn | md5sum'
	c cpu-ipseity expect "$REF" taskset -c 3 sh -c 'seq 1 3000 | sort -rn | md5sum'
	c docker-$([ $((n%2)) = 0 ] && echo power || echo ipseity) expect 42 docker --context $([ $((n%2)) = 0 ] && echo t-power || echo t-ipseity) run --rm alpine sh -c 'echo $((6*7))'
	c nfs nfs
	c smi sh -c 'nvidia-smi -L | grep -q "RTX 4090"'
	[ $((n%3)) = 0 ] && c swap expect ok hog
	sleep 5
done
rm -f /kw/home/root/chaos/soak.$
echo "@@ SOAK-END n=$n"
`;

async function soak() {
	const minutes = Number(opt("minutes", 120)), session = Number(opt("session", 15));
	const file = join(RESULTS, "soak.jsonl");
	await ready();
	const end = L.now() + minutes * 60000;
	const counters = {};
	const count = (name, ok) => ((counters[name] ??= { ok: 0, bad: 0 })[ok ? "ok" : "bad"]++);
	const bads = [];
	const samples = [];
	// Daemons: rss, threads, fds every 60 s.
	const sampleLoop = (async () => {
		while (L.now() < end + 60000) {
			const [hp] = await L.headPids();
			const s = { t: L.now(), power: await nodeStat("power"), ipseity: await nodeStat("ipseity"), head: hp ? await L.procStats(L.HEAD.host, hp) : null,
				kwuser: { power: (await L.procTree("power", null)).filter((p) => p.class === "test" || p.class === "orphan").length, ipseity: (await L.procTree("ipseity", null)).filter((p) => p.class === "test" || p.class === "orphan").length } };
			samples.push(s);
			L.record(file, { sample: s });
			await L.sleep(60000);
		}
	})();
	// Guest sessions, back to back.
	const guestLoop = (async () => {
		let i = 0;
		while (L.now() + 120000 < end) {
			const dur = Math.min(session * 60, Math.floor((end - L.now()) / 1000) - 60);
			const g = L.guest(`set -- ${dur}\n${SOAK_GUEST}`, { timeout: dur + 300, mem: 512, onLine: (l) => {
				const m = l.match(/^@@ C (\S+) (ok|bad)(.*)$/);
				if (m) {
					count(m[1], m[2] === "ok");
					if (m[2] === "bad") bads.push(`${L.iso()} ${m[1]} ${m[3].trim()}`);
				}
			} });
			const r = await g.done;
			const ended = r.markers.some(([, l]) => l.startsWith("@@ SOAK-END"));
			count("guest-session", r.code === 0 && ended);
			if (!(r.code === 0 && ended)) bads.push(`${L.iso()} guest session ${i}: exit ${r.code} ${keepLog(`soak-guest-${i}`, r.lines)}`);
			log(`soak guest session ${i++}: exit ${r.code}, ${ended ? "complete" : "INCOMPLETE"}; ${JSON.stringify(counters)}`);
		}
	})();
	// kwapp sessions: 20 s of vkcube every 3 min, closed, its processes gone within 15 s.
	const appLoop = (async () => {
		const { spawn } = await import("node:child_process");
		while (L.now() + 60000 < end) {
			const c = spawn(process.execPath, [join(L.ROOT, "node/bench/chaos-app.mjs"), "node", "--", "vkcube"], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, KWAPP_DIR: "/kw/home/root/chaos/bin" } });
			c.stdin.end(L.nodeUrl("power"));
			let frames = 0;
			c.stdout.on("data", (d) => { const m = String(d).match(/FRAMES (\d+)/g); if (m) frames = Number(m.pop().split(" ")[1]); });
			await L.sleep(20000);
			c.kill("SIGTERM");
			const [gone, left] = await untilGone("power", (p) => APP_RE.test(p.args), 15000);
			const ok = frames >= 600 && gone !== null;
			count("kwapp", ok);
			if (!ok) bads.push(`${L.iso()} kwapp frames ${frames} gone ${gone} left ${left.join(";")}`);
			await L.sleep(160000);
		}
	})();
	// Bursts through the head: 100 programs from 4 clients every 5 min.
	const burstLoop = (async () => {
		while (L.now() + 60000 < end) {
			const r = await burst(100, 4);
			count("burst100", r.ok === 100);
			if (r.ok !== 100) bads.push(`${L.iso()} burst ${JSON.stringify(r)}`);
			await L.sleep(300000);
		}
	})();
	await Promise.all([guestLoop, appLoop, burstLoop]);
	await sampleLoop;
	// Leaks: each daemon's series, its first and last, and the slope of a least-squares line per hour.
	const series = {};
	for (const d of ["power", "ipseity", "head"]) for (const k of ["rss", "threads", "fds"]) {
		const pts = samples.filter((s) => s[d]).map((s) => [(s.t - samples[0].t) / 3.6e6, s[d][k]]);
		if (pts.length < 2) continue;
		const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
		const slope = pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0);
		const mono = pts.every((p, i) => i === 0 || p[1] >= pts[i - 1][1]);
		series[`${d}.${k}`] = { first: pts[0][1], min: Math.min(...pts.map((p) => p[1])), max: Math.max(...pts.map((p) => p[1])), last: pts[n - 1][1], perHour: Math.round(slope), monotonic: mono };
	}
	const summary = { minutes, counters, bads, series };
	L.record(file, { summary });
	log("soak:", JSON.stringify(summary, null, 1));
}

// --- /kw from other machines after a guest's NFS client vanished -------------------------------------------

/**
 * A guest writes and reads files in /kw/home/root/chaos (an open file the
 * whole time); then its node is killed (`--how nodekill`) or the guest
 * itself (`--how guestkill`). Meanwhile ipseity (an NFS client of the same
 * server) touches the same files and directory every second, and the head
 * starts programs on t-ipseity in a new directory there: how long each
 * waits (knfsd keeps a vanished client's state, delegations included, for
 * its lease time, 90 s here).
 */
async function nfsState() {
	const how = opt("how", "nodekill"), reps = Number(opt("reps", 2));
	const file = join(RESULTS, "nfs-state.jsonl");
	for (let rep = 1; rep <= reps; rep++) {
		await ready();
		const T = `${process.pid}${rep}`;
		const script = String.raw`
mkdir -p /kw/home/root/chaos/st-${T}
exec 7>/kw/home/root/chaos/st-${T}/held
( while :; do echo $RANDOM >&7; head -c 65536 /dev/urandom > /kw/home/root/chaos/st-${T}/w.$((RANDOM % 8)); cat /kw/home/root/chaos/st-${T}/held > /dev/null; sleep 0.2; done ) &
sleep 5
echo "@@ READY"
sleep 400
`;
		const g = L.guest(script, { timeout: 500, nodeCores: 0, cpus: 1 });
		try {
			await L.waitLine(g, (l) => l.startsWith("@@ READY"), 240000);
		} catch {
			g.proc.kill("SIGKILL");
			log("nfs-state: no READY");
			continue;
		}
		// ipseity: each second, a stat, a read of a file the guest wrote, a write of one it holds open (timeout 120 s each).
		const probe = `cd /kw/home/root/chaos/st-${T} && for i in $(seq 150); do s=$(date +%s%3N); timeout 120 stat held >/dev/null; a=$(( $(date +%s%3N) - s )); s=$(date +%s%3N); timeout 120 cat w.1 > /dev/null 2>&1; b=$(( $(date +%s%3N) - s )); s=$(date +%s%3N); timeout 120 sh -c 'echo x >> held'; c=$(( $(date +%s%3N) - s )); echo "$(date +%s%3N) $a $b $c"; sleep 1; done`;
		const t0 = L.now();
		const probeP = L.ssh("ipseity", probe, { timeout: 600000, ok: true });
		await L.sleep(5000);
		const tF = how === "nodekill" ? await L.killNode("power") : (g.proc.kill("SIGKILL"), L.now());
		// The head: a program on t-ipseity in a new directory under the guest's (mkdir -p there, then the program), every 3 s.
		const starts = [];
		const h = await headConnect();
		for (let i = 0; i < 40; i++) {
			const ts = L.now();
			const r = await h.start({ node: "t-ipseity", argv: ["true"], env: PATH_ENV, cwd: `/kw/home/root/chaos/st-${T}/d${i}`, mkcwd: true, detach: true }).then(() => "ok", (e) => e.message);
			starts.push([ts - tF, L.now() - ts, r]);
			await L.sleep(3000);
		}
		h.close();
		if (how === "nodekill") await L.startNode("power");
		const out = await probeP;
		g.proc.kill("SIGKILL");
		const rows = out.trim().split("\n").map((l) => l.split(" ").map(Number)).filter((r) => r.length === 4).map(([t, a, b, c]) => [t - tF, a, b, c]);
		const worst = (k) => rows.reduce((m, r) => (r[k] > m[1] ? [r[0], r[k]] : m), [0, 0]);
		const slowStarts = starts.filter(([, ms]) => ms > 2000);
		const rec = { how, rep, statWorst: worst(1), readWorst: worst(2), writeWorst: worst(3), stalls: rows.filter((r) => r[1] > 1000 || r[2] > 1000 || r[3] > 1000).map((r) => r.join("/")), starts: slowStarts, startsOk: starts.filter(([, , r]) => r === "ok").length, startsN: starts.length };
		L.record(file, rec);
		log(`nfs-state ${how} rep ${rep}: worst (ms after the fault, ms) stat ${rec.statWorst} read ${rec.readWorst} write ${rec.writeWorst}; head starts ok ${rec.startsOk}/${rec.startsN}, slow: ${JSON.stringify(slowStarts.slice(0, 6))}`);
		await L.ssh("power-gpu", `rm -rf /kw/home/root/chaos/st-${T}`, { ok: true });
	}
}

// --- report: the results files as tables ---------------------------------------------------------------

function report() {
	const { readdirSync } = require_fs();
	const files = readdirSync(RESULTS).filter((f) => f.startsWith("node-") && f.endsWith(".jsonl"));
	for (const f of files.sort()) {
		const recs = readFileSync(join(RESULTS, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.w && (!opt("since") || r.at >= opt("since")));
		if (!recs.length) continue;
		const guestExit = {};
		for (const r of recs) guestExit[r.exit] = (guestExit[r.exit] ?? 0) + 1;
		console.log(`\n${f.replace(".jsonl", "")}: ${recs.length} guest runs; guest exit ${JSON.stringify(guestExit)} (0 poweroff, 253 panic)`);
		const names = [...new Set(recs.flatMap((r) => [...Object.keys(r.w), ...Object.keys(r.r)]))];
		console.log("| workload | phase 1 (fault) | first failure after the fault, ms (median, max) | recovery |");
		console.log("| --- | --- | --- | --- |");
		for (const n of names) {
			const w = recs.map((r) => r.w[n]).filter(Boolean), rr = recs.map((r) => r.r[n]).filter(Boolean);
			const tally = (xs) => Object.entries(xs.reduce((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {})).map(([k, v]) => `${k} ×${v}`).join(", ");
			const p1 = tally(w.map((x) => (x.what === "FAIL" ? `FAIL ${x.info.match(/rc=(\d+)/)?.[1]}` : x.what)));
			const ts = w.filter((x) => x.what === "FAIL" && x.t >= 0).map((x) => x.t);
			const rec = tally(rr.map((x) => (x.hung ? "HUNG" : `rc ${x.rc}`)));
			console.log(`| ${n} | ${p1 || "-"} | ${ts.length ? `${pct(ts, 0.5)}, ${Math.max(...ts)}` : "-"} | ${rec || "-"} |`);
		}
	}
}
function require_fs() {
	return { readdirSync: (d) => (globalThis.__fs ??= process.getBuiltinModule("node:fs")).readdirSync(d) };
}

// --- commands ----------------------------------------------------------------------------

const cmd = argv[0];
if (cmd === "setup") {
	await L.setup(log);
	await ready();
	log("test nodes and head up; head URL in", L.headUrlFile());
} else if (cmd === "status") {
	for (const n of Object.keys(L.NODES)) log(n, "kwnode pids", await L.nodePids(n), "tree", (await L.procTree(n)).filter((p) => p.class !== "deployed").map((p) => `${p.class}:${p.pid}:${p.args.slice(0, 40)}`));
	log("head pids", await L.headPids());
} else if (cmd === "teardown") {
	for (const n of Object.keys(L.NODES)) {
		await L.heal(n);
		await L.unNetem(n);
		await L.stopNode(n);
		await L.ssh(L.NODES[n].host, "docker ps -aq --filter name=kwchaos | xargs -r docker rm -f", { ok: true });
	}
	await L.stopHead();
	await L.ssh("power-gpu", "rm -rf /kw/home/root/chaos", { ok: true });
	log("stopped; /root/kwtest and", L.NODES.power.bin, "stay (rm -rf them to remove)");
} else if (cmd === "node") {
	await nodeFault();
} else if (cmd === "head") {
	await headKill();
} else if (cmd === "vanish") {
	await vanish();
} else if (cmd === "exhaust") {
	await exhaust();
} else if (cmd === "soak") {
	await soak();
} else if (cmd === "nfs") {
	await nfsState();
} else if (cmd === "report") {
	report();
} else {
	console.error("usage: see the header of node/bench/chaos.mjs");
	process.exit(2);
}
process.exit(0);
