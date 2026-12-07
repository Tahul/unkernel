#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Performance proof (node/bench/README.md, Performance): for each path a
// guest or client takes to the nodes, the floor from measured primitives
// (ping, raw TCP echo, iperf3, the server's own disk, spawn, NVENC, decode)
// and the real path, measured on the deployed system, and their difference.
// Each section stores its raw samples in /tmp/kwproof/SECTION.json; `report`
// (the default after the sections run) derives the table from all stored.
//
//   node node/bench/proof.mjs [SECTION...] [--runs N] [--json]
//
// Sections: prim (from this machine: ping, TCP echo, iperf3, kwnode PING,
// EXEC and the head's start from the SDK, ssh; node to node), server (on
// each node over ssh: spawn and the sandbox, compute, disks, Docker; NVENC
// and the grab on power-gpu), frames (bench/frames.mjs from here), traffic
// (bench/traffic.mjs splits), guest (a Debian guest with both nodes:
// remote CPU syscalls, kwrun, /kw, Docker, the kw network; containers set up
// and removed around it), swap (a 256 MiB guest on each node's swap; swapra
// the same with readahead by cluster), head (a guest through the head), app (bench/app.mjs --probe at 1080p60 and
// 120, then the stream decoded here alone). No section: report only. Each
// section also stores the nodes' and this machine's load (load-SECTION.json).
// --on power|ipseity runs server, frames or traffic on one node.
// Needs ssh ipseity and ssh power-gpu as root, /tmp/kwnode-url (ipseity),
// /tmp/kwnode-url-gpu (power-gpu) and /tmp/kwhead-url; prints no token.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { loadavg } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../..", import.meta.url).pathname;
const STATE = "/tmp/kwproof";
const NODES = {
	power: { ssh: "power-gpu", name: "power-gpu", ip: "100.120.65.76", url: "/tmp/kwnode-url-gpu", kwnet: 1 },
	ipseity: { ssh: "ipseity", name: "ipseity", ip: "100.93.67.108", url: "/tmp/kwnode-url", kwnet: 2 },
};
const NODEBIN = "/root/unkernel/vendor/toolchain/node-v24.23.0-linux-x64/bin/node";
const argv = process.argv.slice(2);
const opt = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const RUNS = Number(opt("--runs", "30"));
// --on NODE: server, frames and traffic on that node alone (power or ipseity), kept beside the other's stored results.
const ON = opt("--on");
const perNode = () => Object.keys(NODES).filter((n) => !ON || n === ON);
const merge = (name, out) => {
	const { at, ...old } = (ON && load(name)) || {};
	save(name, { ...old, ...out });
};
const json = argv.includes("--json");
const sections = argv.filter((a, i) => !a.startsWith("--") && !(i && ["--runs", "--on"].includes(argv[i - 1])));
mkdirSync(STATE, { recursive: true, mode: 0o700 });
const url = (n) => readFileSync(NODES[n].url, "utf8").trim();
const headUrl = () => readFileSync("/tmp/kwhead-url", "utf8").trim();
const now = () => Number(process.hrtime.bigint()) / 1e6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => process.stderr.write(`proof: ${m}\n`);
const save = (name, data) => writeFileSync(join(STATE, `${name}.json`), JSON.stringify({ at: new Date().toISOString(), ...data }, null, 1));
const load = (name) => (existsSync(join(STATE, `${name}.json`)) ? JSON.parse(readFileSync(join(STATE, `${name}.json`), "utf8")) : undefined);
const redact = (s) => s.replace(/token=[^\s"']*/g, "token=…");

// --- statistics -------------------------------------------------------------------------

const sorted = (a) => [...a].sort((x, y) => x - y);
const pct = (a, p) => (a?.length ? sorted(a)[Math.min(a.length - 1, Math.floor(a.length * p))] : undefined);
const med = (a) => {
	if (!a?.length) return undefined;
	const s = sorted(a), m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const p95 = (a) => pct(a, 0.95);
const mean = (a) => (a?.length ? a.reduce((x, y) => x + y, 0) / a.length : undefined);

// --- running things ---------------------------------------------------------------------

/** Runs `cmd` (argv) here; resolves { code, out, err, ms }. */
function run(cmd, args, { input, timeout = 600000, env, tee } = {}) {
	return new Promise((resolve) => {
		const t0 = now();
		const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: env ?? process.env });
		let out = "", err = "";
		const stamp = (d) => tee && appendFileSync(tee, redact(String(d)));
		p.stdout.on("data", (d) => ((out += d), stamp(d)));
		p.stderr.on("data", (d) => ((err += d), stamp(d)));
		const timer = setTimeout(() => p.kill("SIGKILL"), timeout);
		p.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, out, err, ms: now() - t0 });
		});
		p.stdin.on("error", () => {});
		if (input !== undefined) p.stdin.end(input);
		else p.stdin.end();
	});
}
const ssh = (n, script, opts) => run("ssh", ["-o", "BatchMode=yes", NODES[n].ssh, "bash -s"], { input: script, ...opts });

/** Parses result lines: `M key v...` (ms samples), `U key us` (one sample, microseconds), `K key text`. */
function parseLines(text, into = { m: {}, k: {} }) {
	for (const raw of text.split("\n")) {
		const l = raw.replace(/\r$/, "").replace(/^.*?(?=\b[MUK] [\w.:-]+ )/, "");
		const m = /^([MUK]) ([\w.:-]+) ?(.*)$/.exec(l);
		if (!m) continue;
		if (m[1] === "K") (into.k[m[2]] ??= []).push(m[3]);
		else {
			const vals = m[3].trim().split(/\s+/).map(Number).filter((v) => Number.isFinite(v));
			(into.m[m[2]] ??= []).push(...(m[1] === "U" ? vals.map((v) => v / 1000) : vals));
		}
	}
	return into;
}

/** Raw TCP echo: `n` sequential 64-byte round trips on one connection (TCP_NODELAY); ms each, and the connect. */
function echoClient(host, port, n) {
	return new Promise((resolve, reject) => {
		const t0 = now();
		const c = connect(port, host);
		c.on("error", reject);
		c.on("connect", async () => {
			const connectMs = now() - t0;
			c.setNoDelay(true);
			const buf = Buffer.alloc(64, 7);
			let got = 0, res;
			c.on("data", (d) => {
				got += d.length;
				if (got >= 64) {
					got -= 64;
					res();
				}
			});
			const out = [];
			for (let i = 0; i < n; i++) {
				const t = now();
				await new Promise((r) => {
					res = r;
					c.write(buf);
				});
				out.push(now() - t);
				await sleep(5);
			}
			c.end();
			resolve({ connectMs, rtt: out });
		});
	});
}
const ECHO_SERVER = (host, port, life = 900000) => `const s=require('net').createServer(c=>{c.setNoDelay(true);c.on('error',()=>{});c.pipe(c)});s.listen(${port},'${host}',()=>console.log('LISTEN',s.address().port));process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(0),${life})`;
const ECHO_CLIENT = `const [h,p,n]=process.argv.slice(1);const t0=process.hrtime.bigint();const c=require('net').connect(+p,h,async()=>{const ct=Number(process.hrtime.bigint()-t0)/1e6;c.setNoDelay(true);const b=Buffer.alloc(64,7);let g=0,res;c.on('data',d=>{g+=d.length;if(g>=64){g-=64;res()}});const o=[];for(let i=0;i<+n;i++){const t=process.hrtime.bigint();await new Promise(r=>{res=r;c.write(b)});o.push((Number(process.hrtime.bigint()-t)/1e6).toFixed(3));await new Promise(r=>setTimeout(r,5))}console.log('K connect',ct.toFixed(3));console.log('M rtt',o.join(' '));c.end()})`;

/** Starts a raw TCP echo server on node `n` at `host:port` (over ssh; it ends with the ssh). */
async function remoteEcho(n, host, port, prefix = "") {
	const p = spawn("ssh", ["-o", "BatchMode=yes", NODES[n].ssh, `${prefix}${NODEBIN} -e "${ECHO_SERVER(host, port)}" kwproof-echo`], { stdio: ["pipe", "pipe", "inherit"] });
	await new Promise((resolve, reject) => {
		let out = "";
		p.stdout.on("data", (d) => {
			out += d;
			if (out.includes("LISTEN")) resolve();
		});
		p.on("close", () => reject(new Error(`echo server on ${n} ended`)));
		setTimeout(() => reject(new Error(`echo server on ${n}: no answer`)), 15000);
	});
	return { stop: () => p.stdin.end() };
}

/** iperf3 from here (or from node `from` over ssh) to `host` on node `n`: Mbit/s, each way, `reps` runs of `secs`. */
async function iperf(n, host, { from, reps = 3, secs = 5, port = 5299, prefix = "" } = {}) {
	const srv = spawn("ssh", ["-o", "BatchMode=yes", NODES[n].ssh, `${prefix}timeout 300 iperf3 -s -p ${port} -B ${host} kwproof`], { stdio: ["pipe", "ignore", "ignore"] });
	await sleep(1500);
	const res = { up: [], down: [] };
	for (let i = 0; i < reps; i++) {
		for (const dir of ["up", "down"]) {
			const args = ["-c", host, "-p", String(port), "-t", String(secs), "-J", ...(dir === "down" ? ["-R"] : [])];
			const r = from ? await ssh(from, `iperf3 ${args.join(" ")}`) : await run("iperf3", args);
			try {
				const j = JSON.parse(r.out);
				res[dir].push(j.end.sum_received.bits_per_second / 1e6);
			} catch {
				log(`iperf3 to ${host} (${dir}) failed: ${(r.err || r.out).slice(0, 200)}`);
			}
		}
	}
	spawnSync("ssh", [NODES[n].ssh, "pkill -f 'iperf3 -s -p " + port + "'"]);
	srv.kill();
	return res;
}

/** ICMP ping from here or from node `from`: ms each. */
async function icmp(host, { from, count = 30, prefix = "" } = {}) {
	const cmd = `${prefix}ping -c ${count} -i 0.2 ${host}`;
	const r = from ? await ssh(from, cmd) : await run("sh", ["-c", cmd]);
	return [...r.out.matchAll(/time[=<]([\d.]+) ms/g)].map((m) => Number(m[1]));
}

// --- prim ------------------------------------------------------------------------------

async function prim() {
	const { KwNode } = await import("../../js/core/kwnode.ts");
	const { execRequest, execMessage, readExec, EXEC_PATH } = await import("../../js/core/kwnode/exec.ts");
	const { KwHead } = await import("../../js/core/kwhead.ts");
	const out = { nodes: {} };
	for (const n of Object.keys(NODES)) {
		const N = NODES[n], r = (out.nodes[n] = {});
		log(`prim: ${n}`);
		const ts = await run("tailscale", ["ping", "--c", "20", "--until-direct=false", N.ip]);
		r.tailscalePing = [...ts.out.matchAll(/in ([\d.]+)ms/g)].map((m) => Number(m[1]));
		r.tailscaleVia = /via (\S+)/.exec(ts.out)?.[1];
		r.icmp = await icmp(N.ip);
		const echo = await remoteEcho(n, N.ip, 7009);
		const e = await echoClient(N.ip, 7009, 200);
		echo.stop();
		r.tcpEcho = e.rtt;
		r.tcpConnect = e.connectMs;
		r.iperf = await iperf(n, N.ip);
		// The kwnode connection: PING frames, then EXEC of `true` as the head and kwrun do (OPEN, OPENED, request, exit).
		const node = await KwNode.connect(url(n), { client: "bench/proof" });
		await node.lease({ cores: 0 });
		r.kwPing = [];
		for (let i = 0; i < 100; i++) {
			r.kwPing.push(await node.ping());
			await sleep(5);
		}
		const execOnce = async (argv) => {
			const t0 = now();
			const s = await node.openStream("exec");
			const opened = now() - t0;
			const w = s.writable.getWriter();
			await w.write(execRequest({ argv, env: { PATH: EXEC_PATH }, cwd: "/kw" }));
			await w.write(execMessage(2));
			w.releaseLock();
			const end = await readExec(s.readable, {});
			s.close();
			if (!("status" in end) || end.status !== 0) throw new Error(`exec on ${n}: ${JSON.stringify(end)}`);
			return [now() - t0, opened];
		};
		await execOnce(["true"]);
		r.sdkExec = [];
		r.sdkExecOpen = [];
		for (let i = 0; i < RUNS; i++) {
			const [t, o] = await execOnce(["true"]);
			r.sdkExec.push(t);
			r.sdkExecOpen.push(o);
		}
		node.close();
		// ssh: a new connection each time, and one multiplexed over a master.
		r.sshFresh = [];
		for (let i = 0; i < 10; i++) r.sshFresh.push((await run("ssh", ["-o", "ControlMaster=no", "-o", "ControlPath=none", N.ssh, "true"])).ms);
		const sock = join(STATE, `cm-${n}`);
		await run("ssh", ["-fNM", "-o", `ControlPath=${sock}`, N.ssh]);
		r.sshMux = [];
		for (let i = 0; i < RUNS; i++) r.sshMux.push((await run("ssh", ["-o", `ControlPath=${sock}`, N.ssh, "true"])).ms);
		await run("ssh", ["-o", `ControlPath=${sock}`, "-O", "exit", N.ssh]);
	}
	// The head from here: start `true` on each node (attached), and its view of the nodes.
	log("prim: head");
	const head = await KwHead.connect(headUrl());
	out.head = { nodes: Object.fromEntries((await head.nodes()).map((x) => [x.name, { rttMs: x.rttMs, up: x.up }])), start: {} };
	const startOnce = (node) => new Promise((resolve, reject) => {
		const t0 = now();
		head.start({ node, argv: ["true"], env: { PATH: EXEC_PATH }, cwd: "/kw" }, {
			output() {},
			done(p) {
				if (p instanceof Error) reject(p);
				else resolve(now() - t0);
			},
		}).catch(reject);
	});
	for (const n of [...Object.keys(NODES), undefined]) {
		const name = n && NODES[n].name;
		await startOnce(name);
		const a = (out.head.start[name ?? "placed"] = []);
		for (let i = 0; i < RUNS; i++) a.push(await startOnce(name));
	}
	head.close?.();
	// The head's machine to the nodes, and node to node (the kw network's floor).
	log("prim: node to node");
	const echo = await remoteEcho("power", NODES.power.ip, 7009);
	const r = parseLines((await ssh("ipseity", `${NODEBIN} -e "${ECHO_CLIENT}" ${NODES.power.ip} 7009 200`)).out);
	echo.stop();
	out.n2n = {
		icmp: await icmp(NODES.power.ip, { from: "ipseity" }),
		tcpEcho: r.m.rtt,
		iperf: await iperf("power", NODES.power.ip, { from: "ipseity" }),
	};
	save("prim", out);
}

// --- server ----------------------------------------------------------------------------

const SPAWN_PY = String.raw`
import os, stat, subprocess, sys, time, pwd
gpu = sys.argv[1] == "1"; n = int(sys.argv[2])
root = []
for p in ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"]:
    if os.path.islink(p): root += ["--symlink", os.readlink(p), p]
    elif os.path.exists(p): root += ["--ro-bind", p, p]
g = []
if gpu:
    for e in sorted(os.listdir("/dev")):
        if e.startswith("nvidia") and stat.S_ISCHR(os.stat("/dev/" + e).st_mode): g += ["--dev-bind-try", "/dev/" + e, "/dev/" + e]
    g += ["--dev-bind-try", "/dev/dri", "/dev/dri"]
u = pwd.getpwnam("kwuser")
sp = ["/usr/bin/setpriv", "--reuid=%d" % u.pw_uid, "--regid=%d" % u.pw_gid, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--"]
env = ["/usr/bin/env", "-i", "--default-signal", "--", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/kw/home/root", "PWD=/kw", "true"]
bw = ["/usr/bin/bwrap", "--die-with-parent", "--unshare-pid", "--ro-bind", "/usr", "/usr"] + root + ["--ro-bind", "/etc", "/etc", "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve", "--proc", "/proc", "--dev", "/dev", "--perms", "1777", "--tmpfs", "/tmp", "--bind", "/kw", "/kw", "--chdir", "/kw"] + g + ["--cap-add", "CAP_SETUID", "--cap-add", "CAP_SETGID", "--"] + sp + env
mini = ["/usr/bin/bwrap", "--ro-bind", "/usr", "/usr"] + root
for name, a in (("true", ["/bin/true"]), ("setpriv", sp + env), ("bwrap", bw), ("unshare-m", ["unshare", "-m", "true"]), ("bwrap-min", mini + ["true"]), ("bwrap-proc", mini + ["--proc", "/proc", "true"]), ("bwrap-dev", mini + ["--dev", "/dev", "true"])):
    subprocess.run(a, stdin=subprocess.DEVNULL, check=True)
    r = []
    for i in range(n):
        t = time.perf_counter(); subprocess.run(a, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True); r.append((time.perf_counter() - t) * 1000)
    print("M spawn.%s %s" % (name, " ".join("%.3f" % x for x in r)))
`;
// Random 4 KiB reads with O_DIRECT (any alignment on NFS), metadata in bulk, a syscall in a loop: the same perl in the guest and on the servers.
// Debian's perl-base has no Time::HiRes: there the clock is clock_gettime(CLOCK_MONOTONIC) as a syscall (113 on aarch64).
const NOW_PL = String.raw`my $HR = eval { require Time::HiRes; 1 };
sub now { return Time::HiRes::time() * 1000 if $HR; my $b = "\0" x 16; syscall(113, 1, $b) == 0 or die "clock_gettime: $!"; my ($s, $ns) = unpack("q q", $b); return $s * 1000 + $ns / 1e6 }
sub nap { select(undef, undef, undef, $_[0]) }
`;
const RAND_PL = NOW_PL + String.raw`use Fcntl qw(O_RDONLY O_DIRECT);
my ($f, $n, $key) = @ARGV; sysopen(my $h, $f, O_RDONLY | O_DIRECT) or die "open: $!"; my $pages = int((-s $f) / 4096); srand(1); my @r;
for (1 .. $n) { my $o = int(rand($pages)) * 4096; my $t = now(); sysseek($h, $o, 0); my $k = sysread($h, my $b, 4096); die "read: $!" unless $k == 4096; push @r, now() - $t }
print "M $key ", join(" ", map { sprintf "%.3f", $_ } @r), "\n";`;
const META_PL = NOW_PL + String.raw`my ($d, $n, $op, $key) = @ARGV; mkdir $d; my $t = now();
for my $i (1 .. $n) { my $p = "$d/f$i"; if ($op eq "create") { open(my $h, ">", $p) or die "$p: $!"; close $h } elsif ($op eq "stat") { stat($p) or die "$p: $!" } else { unlink($p) or die "$p: $!" } }
printf "M $key %.4f\n", (now() - $t) / $n;`;
// On a remote CPU each clock read is itself a syscall: two reads back to back are one syscall round trip apart (the
// kernel reads the clock in each); with getppid between them, two.
const SYS_PL = NOW_PL + String.raw`my ($n, $key) = @ARGV; now() for 1 .. 20; my (@a, @b);
for (1 .. $n) { my $t0 = now(); my $t1 = now(); push @a, $t1 - $t0 }
for (1 .. $n) { my $t0 = now(); syscall(173); my $t1 = now(); push @b, $t1 - $t0 }
print "M $key ", join(" ", map { sprintf "%.4f", $_ } @a), "\n";
print "M $key.getppid ", join(" ", map { sprintf "%.4f", $_ } @b), "\n";`;
const b64 = (s) => Buffer.from(s).toString("base64");

function serverScript(n, runs) {
	const gpu = n === "power";
	return `set -u
KW=/kw/home/root/kwproof-${n}; LOCAL=/var/tmp/kwproof; mkdir -p $KW $LOCAL
echo ${b64(SPAWN_PY)} | base64 -d > $LOCAL/spawn.py; echo ${b64(RAND_PL)} | base64 -d > $LOCAL/rand.pl; echo ${b64(META_PL)} | base64 -d > $LOCAL/meta.pl
U() { echo "U $1 $2"; }
tm() { local k=$1; shift; local s=$(date +%s%N); "$@" >/dev/null 2>&1; U $k $(( ($(date +%s%N)-s)/1000 )); }
python3 $LOCAL/spawn.py ${gpu ? 1 : 0} ${runs}
# Compute natively: the same commands as kwrun's in the guest.
for i in 1 2 3; do tm native.sha sh -c 'head -c 1073741824 /dev/zero | sha256sum'; tm native.awk sh -c 'seq 1 2000000 | awk "{s+=\\$1} END{print s}"'; done
# Disks: 1 GiB written with fsync, read with O_DIRECT (no cache drop on a shared machine), random 4 KiB at queue depth 1, metadata.
for where in local:$LOCAL kw:$KW; do k=\${where%%:*}; d=\${where#*:}
  for i in 1 2; do tm disk.$k.write dd if=/dev/zero of=$d/seq bs=1M count=1024 conv=fsync; tm disk.$k.read dd if=$d/seq of=/dev/null bs=1M iflag=direct; done
  echo "K fio.$k $(fio --name=rr --filename=$d/seq --rw=randread --bs=4k --direct=1 --iodepth=1 --ioengine=psync --runtime=8 --time_based --output-format=json 2>/dev/null | tr -d '\\n')"
  [ $k = kw ] && perl $LOCAL/rand.pl $d/seq 500 disk.kw.rand
  perl $LOCAL/meta.pl $d/m 1000 create meta.$k.create; perl $LOCAL/meta.pl $d/m 1000 stat meta.$k.stat; perl $LOCAL/meta.pl $d/m 1000 unlink meta.$k.unlink
  rm -rf $d/seq $d/m
done
# NFS RPCs per metadata operation on this client (ipseity mounts /kw over NFS).
if grep -q ' /kw nfs4' /proc/mounts; then rpc() { awk '/^proc4/{s=0; for(i=3;i<=NF;i++) s+=$i; print s}' /proc/net/rpc/nfs; }
  a=$(rpc); perl $LOCAL/meta.pl $KW/m 1000 create x >/dev/null; b=$(rpc); perl $LOCAL/meta.pl $KW/m 1000 stat x >/dev/null; c=$(rpc); perl $LOCAL/meta.pl $KW/m 1000 unlink x >/dev/null; d=$(rpc)
  echo "K nfsrpc create=$((b-a)) stat=$((c-b)) unlink=$((d-c))"; rm -rf $KW/m; fi
# Docker on the server.
docker run --rm alpine true >/dev/null 2>&1
for i in $(seq 10); do tm docker.run docker run --rm alpine true; done
for i in 1 2 3; do tm docker.sha docker run --rm alpine sh -c 'head -c 1073741824 /dev/zero | sha256sum'; done
${gpu ? `# NVENC: kwapp's encoder settings on frames grabbed from an Xvfb screen at 1080p; the grab alone at an unpaced rate.
Xvfb :87 -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 & X=$!; sleep 1
for fps in 60 120; do echo "M nvenc.$fps $(DISPLAY=:87 ffmpeg -hide_banner -nostdin -benchmark_all -f x11grab -draw_mouse 0 -framerate $fps -r $fps -video_size 1920x1080 -i :87 -frames:v 600 -c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -delay 0 -bf 0 -rc vbr -b:v 30M -maxrate 30M -bufsize $((30000000*2/fps)) -g 100000 -intra-refresh 1 -f null - 2>&1 | awk '/real encode_video/{printf "%.3f ", $(NF-3)/1000}')"; done
s=$(date +%s%N); ffmpeg -hide_banner -nostdin -loglevel error -f x11grab -draw_mouse 0 -framerate 2000 -video_size 1920x1080 -i :87 -frames:v 600 -f null - ; U grab.1080 $(( ($(date +%s%N)-s)/600/1000 ))
kill $X
nvidia-smi --query-gpu=name,driver_version --format=csv,noheader | sed 's/^/K gpu /'` : ""}
rm -rf $KW $LOCAL
echo "K load $(cut -d' ' -f1-3 /proc/loadavg)"
`;
}

async function server() {
	const out = {};
	for (const n of perNode()) {
		log(`server: ${n}`);
		const r = await ssh(n, serverScript(n, RUNS), { timeout: 1800000 });
		if (r.code) log(`server ${n}: exit ${r.code}: ${r.err.slice(-500)}`);
		out[n] = parseLines(r.out);
	}
	merge("server", out);
}

// --- frames, traffic ---------------------------------------------------------------------

async function frames() {
	const out = {};
	for (const n of perNode()) {
		const u = new URL(url(n));
		const token = new URLSearchParams(u.hash.slice(1)).get("token");
		log(`frames: ${n}`);
		const r = await run(process.execPath, [join(ROOT, "node/bench/frames.mjs"), u.host, token, "--secs", "3"], { timeout: 300000 });
		out[n] = { text: redact(r.out), code: r.code };
		const m = /RUN\/EVENT[^:]*: \d+ round trips\/s, ([\d.]+) us each/.exec(r.out);
		out[n].runUs = m && Number(m[1]);
	}
	merge("frames", out);
}

async function traffic() {
	const out = {};
	for (const n of perNode()) {
		log(`traffic: ${n}`);
		const r = await run(process.execPath, [join(ROOT, "node/bench/traffic.mjs"), url(n), "--json", "--only", "syscalls,fork-exec,compute"], { timeout: 1200000 });
		try {
			out[n] = JSON.parse(r.out.slice(r.out.indexOf("{")));
		} catch {
			out[n] = { error: redact((r.err || r.out).slice(-800)) };
		}
	}
	merge("traffic", out);
}

// --- guests ----------------------------------------------------------------------------

let guestSeq = 0;
/** Boots Debian here with `args`, runs `script` as root once /kw and kwrun are there; resolves { code, out, ms }. */
function guest(script, args, { timeout = 2400 } = {}) {
	const dir = join(STATE, "guest", `${process.pid}-${guestSeq++}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "c.sh"), script);
	const wait = "for i in $(seq 120); do mountpoint -q /kw && command -v kwrun >/dev/null && break; sleep 1; done";
	const input = ["sleep 2", "stty -echo", wait, "cp /proof/c.sh /tmp/c.sh; bash /tmp/c.sh 2>&1; echo '@@ SCRIPT-END'; poweroff -f", ""].join("\n");
	const a = [join(ROOT, "js/cli.ts"), "--distro", "debian", "--user", "root", ...args, "--mount", `${dir}:/proof:ro`, "--input", input];
	log(`guest: output in ${dir}/live.txt`);
	return run(process.execPath, a, { timeout: timeout * 1000, tee: join(dir, "live.txt") }).then((r) => {
		const text = redact(r.out + r.err).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
		writeFileSync(join(dir, "out.txt"), text);
		if (!text.includes("@@ SCRIPT-END")) log(`guest: no SCRIPT-END (exit ${r.code}); see ${dir}/out.txt`);
		return { code: r.code, out: text, ms: r.ms };
	});
}
const GUEST_LIB = `U() { echo "U $1 $2"; }
t0() { S=\${EPOCHREALTIME/./}; }
t1() { U "$1" $(( \${EPOCHREALTIME/./} - S )); }
echo ${b64(RAND_PL)} | base64 -d > /tmp/rand.pl; echo ${b64(META_PL)} | base64 -d > /tmp/meta.pl; echo ${b64(SYS_PL)} | base64 -d > /tmp/sys.pl
`;
const ECHO_PL = NOW_PL + String.raw`use IO::Socket::INET; use Socket qw(IPPROTO_TCP TCP_NODELAY);
my ($h, $p, $n, $key) = @ARGV; my $t0 = now(); my $s = IO::Socket::INET->new(PeerAddr => $h, PeerPort => $p, Proto => "tcp") or die "connect: $!"; my $ct = now() - $t0;
setsockopt($s, IPPROTO_TCP, TCP_NODELAY, 1); my $b = "x" x 64; my @r;
for (1 .. $n) { my $t = now(); syswrite($s, $b); my $g = 0; while ($g < 64) { my $k = sysread($s, my $x, 64 - $g); die "eof" unless $k; $g += $k } push @r, now() - $t; nap(0.005) }
printf "M $key.connect %.3f\n", $ct; print "M $key ", join(" ", map { sprintf "%.3f", $_ } @r), "\n";`;

/** The kw network's test containers: alpine on each node at 10.88.N.250, with a TCP echo (7007), HTTP of a 64 MiB file (8008) and iperf3 (5201) in its network namespace. */
const netUp = (n) => `set -e
docker rm -f kwproof-net >/dev/null 2>&1 || true
docker run -d --name kwproof-net --network kw --ip 10.88.${NODES[n].kwnet}.250 alpine sleep 7200 >/dev/null
P=$(docker inspect -f '{{.State.Pid}}' kwproof-net); mkdir -p /tmp/kwproof-www; head -c 64M /dev/urandom > /tmp/kwproof-www/blob
A=10.88.${NODES[n].kwnet}.250
nsenter -t $P -n setsid timeout 7200 ${NODEBIN} -e "${ECHO_SERVER("10.88." + NODES[n].kwnet + ".250", 7007, 7200000).replace("process.stdin.resume();process.stdin.on('end',()=>process.exit(0));", "")}" kwproof-echo >/dev/null 2>&1 < /dev/null &
nsenter -t $P -n setsid timeout 7200 python3 -m http.server 8008 --bind $A -d /tmp/kwproof-www >/dev/null 2>&1 < /dev/null &
nsenter -t $P -n setsid timeout 7200 iperf3 -s -p 5201 -B $A >/dev/null 2>&1 < /dev/null &
sleep 1; echo up`;
const netDown = `docker rm -f kwproof-net >/dev/null 2>&1; pkill -f 'kwproof-echo|kwproof-www|iperf3 -s -p 5201 -B 10.88' ; rm -rf /tmp/kwproof-www; echo down`;

async function guestMain() {
	for (const n of Object.keys(NODES)) log(`guest: containers on ${n}: ${(await ssh(n, netUp(n))).out.trim()}`);
	const script = `${GUEST_LIB}
echo ${b64(ECHO_PL)} | base64 -d > /tmp/echo.pl
echo "K cpus $(nproc) $(cat /sys/devices/system/cpu/online)"
# (1) a syscall on each CPU: 0 local, 2 power-gpu's core, 3 ipseity's.
for c in 0 2 3; do taskset -c $c perl /tmp/sys.pl 300 sys.cpu$c; done
# (2) kwrun straight to each node; the guest's own process start for scale.
for i in $(seq ${RUNS}); do t0; /bin/true; t1 guest.true; done
for i in $(seq 10); do t0; kwrun --help >/dev/null 2>&1; t1 kwrun.help; done
for n in power-gpu ipseity; do kwrun -n --on $n true; for i in $(seq ${RUNS}); do t0; kwrun -n --on $n true; t1 kwrun.$n; done; done
for n in power-gpu ipseity; do for i in 1 2 3; do
  t0; kwrun -n --on $n sh -c 'head -c 1073741824 /dev/zero | sha256sum' >/dev/null; t1 kwsha.$n
  t0; kwrun -n --on $n sh -c 'seq 1 2000000 | awk "{s+=\\$1} END{print s}"' >/dev/null; t1 kwawk.$n
done; done
# (3) /kw through power-gpu's nfs service.
rpc() { awk '/^proc4/{s=0; for(i=3;i<=NF;i++) s+=$i; print s}' /proc/net/rpc/nfs; }
D=/kw/home/root/kwproof-guest; mkdir -p $D
for i in 1 2; do t0; dd if=/dev/zero of=$D/seq bs=1M count=128 conv=fsync 2>/dev/null; t1 nfs.write128
  sync; echo 3 > /proc/sys/vm/drop_caches; t0; dd if=$D/seq of=/dev/null bs=1M 2>/dev/null; t1 nfs.read128
  t0; dd if=$D/seq of=/dev/null bs=1M iflag=direct 2>/dev/null; t1 nfs.read128direct; done
a=$(rpc); perl /tmp/rand.pl $D/seq 500 nfs.rand; b=$(rpc); echo "K nfsrpc rand=$((b-a))"
a=$(rpc); perl /tmp/meta.pl $D/m 1000 create meta.create; b=$(rpc); perl /tmp/meta.pl $D/m 1000 stat meta.stat; c=$(rpc)
sync; echo 3 > /proc/sys/vm/drop_caches; perl /tmp/meta.pl $D/m 1000 stat meta.statcold; d=$(rpc); perl /tmp/meta.pl $D/m 1000 unlink meta.unlink; e=$(rpc)
echo "K nfsrpc create=$((b-a)) stat=$((c-b)) statcold=$((d-c)) unlink=$((e-d))"
rm -rf $D
# (5) the kw network: power-gpu's container (10.88.1.250) and ipseity's (10.88.2.250), both through power-gpu's node.
for ip in 10.88.1.250 10.88.2.250; do perl /tmp/echo.pl $ip 7007 200 net.$ip
  for i in 1 2 3; do curl -s -o /dev/null -w "K curl.$ip %{time_connect} %{time_total} %{size_download}\\n" http://$ip:8008/blob; done; done
# (4) Docker on each node (the first docker command installs docker-cli).
docker context ls >/dev/null 2>&1; docker context ls 2>&1 | sed 's/^/K ctx /'
for i in $(seq 5); do t0; docker --context power-gpu context show >/dev/null 2>&1; t1 docker.cli; done
for c in power-gpu ipseity; do docker --context $c run --rm alpine true >/dev/null 2>&1
  for i in $(seq 10); do t0; docker --context $c run --rm alpine true >/dev/null 2>&1; t1 docker.run.$c; done
  for i in 1 2 3; do t0; docker --context $c run --rm alpine sh -c 'head -c 1073741824 /dev/zero | sha256sum' >/dev/null 2>&1; t1 docker.sha.$c; done; done
`;
	log("guest: booting (both nodes, a core of each)");
	const g = await guest(script, ["--cpus", "2", "--mem", "1024", "--node", url("power"), "--node", url("ipseity"), "--node-cores", "1", "--node-stats"]);
	const out = parseLines(g.out);
	out.code = g.code;
	out.nodeStats = g.out.slice(Math.max(0, g.out.indexOf("@@ SCRIPT-END"))).split("\n").slice(0, 300).join("\n");
	// Container to container (power-gpu's to ipseity's), from inside power-gpu's container's network namespace.
	log("guest: container to container");
	const P = "nsenter -t $(docker inspect -f '{{.State.Pid}}' kwproof-net) -n ";
	out.c2c = {
		icmp: await icmp("10.88.2.250", { from: "power", prefix: P.replace(" -n ", " -n ") }),
		tcpEcho: parseLines((await ssh("power", `${P}${NODEBIN} -e "${ECHO_CLIENT}" 10.88.2.250 7007 200`)).out).m.rtt,
	};
	const ip = { up: [], down: [] };
	for (let i = 0; i < 3; i++) for (const dir of ["up", "down"]) {
		const r = await ssh("power", `${P}iperf3 -c 10.88.2.250 -p 5201 -t 5 -J ${dir === "down" ? "-R" : ""}`);
		try {
			ip[dir].push(JSON.parse(r.out).end.sum_received.bits_per_second / 1e6);
		} catch {}
	}
	out.c2c.iperf = ip;
	for (const n of Object.keys(NODES)) await ssh(n, netDown);
	save("guest", out);
}

// swapra: the same with the kernel's swap readahead by cluster (vma_ra_enabled false: page-cluster's 64 pages at each fault) instead of by VMA.
async function guestSwap(ra = false) {
	const SWAP_PL = NOW_PL + String.raw`my ($mib, $n, $tag) = @ARGV;
sub vm { open(my $v, "<", "/proc/vmstat"); my %v; while (<$v>) { my ($k, $x) = split; $v{$k} = $x } \%v }
sub pc { open(my $f, ">", "/proc/sys/vm/page-cluster"); print $f "$_[0]\n"; close $f }
open(my $r, "<", "/dev/urandom"); read($r, my $blk, 1 << 20); my $s = $blk x $mib; my $pages = $mib * 256;
my $seq = sub { my $k = shift; my $v0 = vm(); my $t = now(); my $x = 0; for my $p (0 .. $pages - 1) { $x += ord(substr($s, $p * 4096 + 100, 1)) } my $dt = now() - $t; my $v1 = vm();
  printf "K %s ms=%.0f pswpin=%d pswpout=%d\n", $k, $dt, $v1->{pswpin} - $v0->{pswpin}, $v1->{pswpout} - $v0->{pswpout} };
pc(6); $seq->("swap.$tag.seq1");
pc(0); srand(7); my @r; my $v0 = vm();
for (1 .. $n) { my $p = int(rand($pages)); my $t = now(); my $c = ord(substr($s, $p * 4096 + 100, 1)); push @r, now() - $t }
my $v1 = vm(); print "M swap.$tag.rand ", join(" ", map { sprintf "%.3f", $_ } @r), "\n";
printf "K swap.$tag.randvm pswpin=%d pswpout=%d\n", $v1->{pswpin} - $v0->{pswpin}, $v1->{pswpout} - $v0->{pswpout};
pc(6); $seq->("swap.$tag.seq2");`;
	const script = `${GUEST_LIB}
echo ${b64(SWAP_PL)} | base64 -d > /tmp/swap.pl
cat /proc/swaps | sed 's/^/K swaps /'; free -m | sed 's/^/K free /'
${ra ? "echo false > /sys/kernel/mm/swap/vma_ra_enabled; echo \"K vma_ra $(cat /sys/kernel/mm/swap/vma_ra_enabled)\"" : ""}
i=0; for d in $(awk 'NR>1{print $1}' /proc/swaps | sort); do i=$((i+1)); tag=$([ $i = 1 ] && echo power || echo ipseity)
  swapoff -a; swapon $d; echo "K swapdev $tag $d"
  taskset -c 0 perl /tmp/swap.pl 384 1500 $tag
done
`;
	log("swap: booting (256 MiB, both nodes' swap)");
	const g = await guest(script, ["--cpus", "2", "--mem", "256", "--node", url("power"), "--node", url("ipseity"), "--node-cores", "1", "--node-stats"]);
	const out = parseLines(g.out);
	out.code = g.code;
	out.nodeStats = g.out.slice(Math.max(0, g.out.indexOf("@@ SCRIPT-END"))).split("\n").slice(0, 300).join("\n");
	save(ra ? "swapra" : "swap", out);
}

async function guestHead() {
	const script = `${GUEST_LIB}
kwrun --list 2>&1 | sed 's/^/K list /'
for i in $(seq 10); do t0; kwrun --help >/dev/null 2>&1; t1 kwrun.help; done
for n in power-gpu ipseity; do kwrun -n --on $n true; for i in $(seq ${RUNS}); do t0; kwrun -n --on $n true; t1 head.$n; done; done
kwrun -n true; for i in $(seq ${RUNS}); do t0; kwrun -n true; t1 head.placed; done
kwrun -n --why true 2>&1 | sed 's/^/K why /'
`;
	log("head: booting (through the head)");
	const g = await guest(script, ["--cpus", "2", "--head", headUrl(), "--node-cores", "0"]);
	const out = parseLines(g.out);
	out.code = g.code;
	save("head", out);
}

// --- app -------------------------------------------------------------------------------

async function app() {
	const out = {};
	for (const fps of [60, 120]) {
		log(`app: 1080p${fps}`);
		const png = join(STATE, `app${fps}.png`);
		const r = await run(process.execPath, [join(ROOT, "node/bench/app.mjs"), url("power"), "--probe", "--secs", "25", "--size", "1920x1080", "--fps", String(fps), "--png", png], { timeout: 180000 });
		const get = (label) => {
			const m = new RegExp(`${label}[^\\n]*?: median ([\\d.]+) ms, p95 ([\\d.]+) ms \\((\\d+)\\)`).exec(r.out);
			return m ? { median: Number(m[1]), p95: Number(m[2]), n: Number(m[3]) } : undefined;
		};
		const o = (out[fps] = {
			text: redact(r.out),
			fps: Number(/([\d.]+) fps and/.exec(r.out)?.[1]),
			rtt: Number(/round trip ([\d.]+) ms/.exec(r.out)?.[1]),
			arrive: get("encoded to arrived here"), deliver: get("encoded to decoded here"),
			encode: get("drawn to encoded"), m2p: get("motion to photon"), i2p: get("input to photon"),
		});
		// The stream decoded here alone, one thread as app.mjs's decoder runs, as fast as it goes: wall time per frame
		// (ffmpeg 8 decodes in a thread of its own, so -benchmark_all no longer times the decoding itself).
		const d = await run("ffmpeg", ["-hide_banner", "-nostdin", "-benchmark", "-threads", "1", "-flags", "low_delay", "-f", "flv", "-i", `${png}.flv`, "-f", "null", "-"]);
		const text = d.err + d.out, frames = Number([...text.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1]), rtime = Number(/rtime=([\d.]+)s/.exec(text)?.[1]);
		o.decode = frames && rtime ? [(rtime * 1000) / frames] : [];
		rmSync(`${png}.flv`, { force: true });
	}
	save("app", out);
}

// --- report ----------------------------------------------------------------------------

function report() {
	const P = load("prim"), S = load("server"), F = load("frames"), T = load("traffic"), G = load("guest"), W = load("swap"), WR = load("swapra"), H = load("head"), A = load("app");
	const rows = [];
	const row = (path, what, floor, real, opts = {}) => rows.push({ path, what, floor, real: real?.median ?? real, p95: real?.p95, n: real?.n, unit: opts.unit ?? "ms", higherBetter: !!opts.hb, floorHow: opts.how ?? "", note: opts.note ?? "" });
	const dist = (a) => (a?.length ? { median: med(a), p95: p95(a), n: a.length } : undefined);
	const rtt = (n) => med(P?.nodes[n]?.tcpEcho);
	const spawnCost = (n) => med(S?.[n]?.m["spawn.bwrap"]);
	for (const n of Object.keys(NODES)) {
		const name = NODES[n].name;
		if (P) {
			row("0 primitives", `${name}: ICMP ping / tailscale ping`, med(P.nodes[n].icmp), dist(P.nodes[n].tailscalePing), { how: "ICMP" });
			row("0 primitives", `${name}: raw TCP echo 64 B`, med(P.nodes[n].icmp), dist(P.nodes[n].tcpEcho), { how: "ICMP" });
			row("0 primitives", `${name}: iperf3 Mac->node / node->Mac, Mbit/s`, med(P.nodes[n].iperf.up), med(P.nodes[n].iperf.down), { unit: "Mbit/s", hb: true, how: "up (floor col) / down (real col)" });
		}
		// (1)
		if (P) row("1 remote CPU", `${name}: kwnode PING frame`, rtt(n), dist(P.nodes[n].kwPing), { how: "TCP echo" });
		if (F?.[n]?.runUs) row("1 remote CPU", `${name}: RUN/EVENT round trip, 1-instruction guest (frames.mjs, mean)`, rtt(n), F[n].runUs / 1000, { how: "TCP echo (median; the RUN figure is a mean)" });
		const blk = /BLK_READ: (\d+) MiB\/s/.exec(F?.[n]?.text ?? "");
		if (blk && P) row("7 swap", `${name}: swap store BLK_READ, 256 KiB x16 in flight (frames.mjs), MB/s`, med(P.nodes[n].iperf.down) / 8, Number(blk[1]) * 1.048576, { unit: "MB/s", hb: true, how: "iperf3 node->Mac" });
		const cpu = n === "power" ? 2 : 3;
		if (G?.m[`sys.cpu${cpu}`]) row("1 remote CPU", `${name}: a syscall round trip on its core (guest: clock_gettime back to back)`, rtt(n), dist(G.m[`sys.cpu${cpu}`]), { how: "TCP echo", note: `with getppid between: ${med(G.m[`sys.cpu${cpu}.getppid`])?.toFixed(2)} ms; local CPU ${med(G.m["sys.cpu0"])?.toFixed(4)} ms` });
		const tr = T?.[n]?.results?.find((x) => x.name === "syscalls");
		if (tr) row("1 remote CPU", `${name}: traffic.mjs syscalls, ms per RUN (RUNs ${tr.runs}, net+node ${tr.netNodeMs?.toFixed(0)}, exec ${tr.execMs?.toFixed(0)}, prep ${tr.prepMs?.toFixed(0)}, other ${tr.otherMs?.toFixed(0)} of ${tr.wallMs.toFixed(0)} ms)`, rtt(n), tr.waitMs / tr.runs, { how: "TCP echo" });
		// (2)
		const execFloor = rtt(n) !== undefined && spawnCost(n) !== undefined ? rtt(n) + spawnCost(n) : undefined;
		if (S) row("2 kwrun", `${name}: sandbox spawn on the node (bwrap+setpriv+env true; plain true ${med(S[n].m["spawn.true"])?.toFixed(2)}, setpriv+env ${med(S[n].m["spawn.setpriv"])?.toFixed(2)})`, med(S[n].m["spawn.true"]), dist(S[n].m["spawn.bwrap"]), { how: "fork+exec true" });
		if (P) row("2 kwrun", `${name}: EXEC true from the Mac (SDK; OPEN->OPENED ${med(P.nodes[n].sdkExecOpen)?.toFixed(1)})`, execFloor, dist(P.nodes[n].sdkExec), { how: "1 RTT + spawn" });
		if (G?.m[`kwrun.${name}`]) row("2 kwrun", `${name}: kwrun -n true in the guest (guest /bin/true ${med(G.m["guest.true"])?.toFixed(1)}, kwrun --help ${med(G.m["kwrun.help"])?.toFixed(1)})`, execFloor, dist(G.m[`kwrun.${name}`]), { how: "1 RTT + spawn" });
		if (P) row("2 kwrun", `${name}: ssh true, new connection / multiplexed`, med(P.nodes[n].sshFresh), dist(P.nodes[n].sshMux), { how: "fresh (floor col)" });
		for (const [k, label] of [["sha", "sha256 of 1 GiB"], ["awk", "seq 2M | awk"]]) {
			if (G?.m[`kw${k}.${name}`]) row("2 kwrun", `${name}: ${label} via kwrun vs native`, med(S?.[n]?.m[`native.${k}`]), dist(G.m[`kw${k}.${name}`]), { how: "native on the node" });
		}
		// (3)
		if (S) {
			const mbs = (ms, mib) => (ms ? (mib * 1.048576) / (ms / 1000) : undefined);
			for (const k of ["local", "kw"]) {
				const fio = (() => {
					try {
						return JSON.parse(S[n].k[`fio.${k}`][0]).jobs[0].read;
					} catch {
						return undefined;
					}
				})();
				row("3 /kw", `${name} ${k === "kw" ? (n === "power" ? "/kw (bind mount)" : "/kw (NFS over the tailnet)") : "local disk"}: seq write / read 1 GiB MB/s`, mbs(med(S[n].m[`disk.${k}.write`]), 1024), mbs(med(S[n].m[`disk.${k}.read`]), 1024), { unit: "MB/s", hb: true, how: "write (floor col) / read O_DIRECT (real col)" });
				if (fio) row("3 /kw", `${name} ${k}: random 4 KiB read QD1 (fio, O_DIRECT), ${fio.iops.toFixed(0)} IOPS`, undefined, { median: fio.clat_ns.percentile["50.000000"] / 1e6, p95: fio.clat_ns.percentile["95.000000"] / 1e6, n: fio.total_ios });
				row("3 /kw", `${name} ${k}: create / stat / unlink, ms per file`, med(S[n].m[`meta.${k}.create`]), med(S[n].m[`meta.${k}.stat`]), { how: "create (floor col) / stat (real col)", note: `unlink ${med(S[n].m[`meta.${k}.unlink`])?.toFixed(3)}` });
			}
			if (S[n].m["disk.kw.rand"]) row("3 /kw", `${name} /kw: random 4 KiB read (perl O_DIRECT)`, n === "ipseity" ? med(P?.n2n?.tcpEcho) : undefined, dist(S[n].m["disk.kw.rand"]), { how: "TCP echo ipseity->power" });
			if (S[n].k.nfsrpc) row("3 /kw", `${name} NFS RPCs per 1000 files: ${S[n].k.nfsrpc[0]}`, undefined, undefined);
		}
	}
	if (G && P && S) {
		const r = rtt("power");
		const mb = (ms, mib) => (mib * 1.048576) / (ms / 1000);
		const pw = (k) => S.power.m[k];
		const iperfDown = med(P.nodes.power.iperf.down) / 8, iperfUp = med(P.nodes.power.iperf.up) / 8;
		row("3 /kw", "guest /kw: seq write 128 MiB conv=fsync, MB/s", Math.min(iperfUp, mb(med(pw("disk.kw.write")), 1024)), mb(med(G.m["nfs.write128"]), 128), { unit: "MB/s", hb: true, how: "min(iperf3 up, server /kw write)" });
		row("3 /kw", "guest /kw: seq read 128 MiB after drop_caches, MB/s", iperfDown, mb(med(G.m["nfs.read128"]), 128), { unit: "MB/s", hb: true, how: "iperf3 down (server cache hot)", note: `O_DIRECT ${mb(med(G.m["nfs.read128direct"]), 128).toFixed(1)} MB/s` });
		let fioKw;
		try {
			fioKw = JSON.parse(S.power.k["fio.kw"][0]).jobs[0].read.clat_ns.percentile["50.000000"] / 1e6;
		} catch {}
		row("3 /kw", `guest /kw: random 4 KiB read O_DIRECT (${G.k.nfsrpc?.[0]})`, r + (fioKw ?? 0), dist(G.m["nfs.rand"]), { how: "1 RTT + server 4K read" });
		const rpcs = Object.fromEntries((G.k.nfsrpc?.[1] ?? "").split(" ").map((x) => x.split("=")).map(([a, b]) => [a, Number(b) / 1000]));
		for (const op of ["create", "stat", "statcold", "unlink"]) {
			const per = rpcs[op];
			row("3 /kw", `guest /kw: ${op}, ms per file (${per?.toFixed(2)} RPCs each)`, per !== undefined ? per * r + (med(pw(`meta.local.${op === "statcold" ? "stat" : op}`)) ?? 0) : undefined, med(G.m[`meta.${op}`]), { how: "RPCs x RTT + server local" });
		}
	}
	// (4)
	if (G && S && P) for (const n of Object.keys(NODES)) {
		const name = NODES[n].name;
		if (G.m[`docker.run.${name}`]) row("4 docker", `${name}: docker run --rm alpine true from the guest (CLI alone ${med(G.m["docker.cli"])?.toFixed(0)})`, med(S[n].m["docker.run"]), dist(G.m[`docker.run.${name}`]), { how: "the same on the server" });
		if (G.m[`docker.sha.${name}`]) row("4 docker", `${name}: sha256 1 GiB in a container, from the guest`, med(S[n].m["docker.sha"]), dist(G.m[`docker.sha.${name}`]), { how: "the same on the server" });
	}
	// (5)
	if (G && P) {
		const rp = rtt("power"), n2n = med(P.n2n.tcpEcho);
		row("5 kw network", "guest -> power-gpu's container, TCP echo (via power-gpu's node)", rp, dist(G.m["net.10.88.1.250"]), { how: "Mac->power TCP echo", note: `connect ${G.m["net.10.88.1.250.connect"]?.[0]?.toFixed(1)}` });
		row("5 kw network", "guest -> ipseity's container, TCP echo (via power-gpu, then the mesh)", rp + n2n, dist(G.m["net.10.88.2.250"]), { how: "Mac->power + power<->ipseity echo", note: `connect ${G.m["net.10.88.2.250.connect"]?.[0]?.toFixed(1)}` });
		for (const ip of ["10.88.1.250", "10.88.2.250"]) {
			const c = (G.k[`curl.${ip}`] ?? []).map((l) => l.split(" ").map(Number));
			if (c.length) row("5 kw network", `guest <- ${ip}: 64 MiB HTTP download, MB/s`, med(P.nodes.power.iperf.down) / 8, med(c.map(([, t, s]) => s / t / 1e6)), { unit: "MB/s", hb: true, how: "iperf3 power->Mac" });
		}
		if (G.c2c) {
			row("5 kw network", "container -> container (power->ipseity) ICMP", med(P.n2n.icmp), dist(G.c2c.icmp), { how: "node->node ICMP" });
			row("5 kw network", "container -> container TCP echo", n2n, dist(G.c2c.tcpEcho), { how: "node->node TCP echo" });
			row("5 kw network", "container -> container iperf3 power->ipseity, Mbit/s", med(P.n2n.iperf.down), med(G.c2c.iperf.up), { unit: "Mbit/s", hb: true, how: "node->node iperf3 same direction" });
			row("5 kw network", "container -> container iperf3 ipseity->power, Mbit/s", med(P.n2n.iperf.up), med(G.c2c.iperf.down), { unit: "Mbit/s", hb: true, how: "node->node iperf3 same direction" });
		}
	}
	// (6)
	if (A && P && S) for (const fps of [60, 120]) {
		const a = A[fps];
		if (!a) continue;
		// ffmpeg's -benchmark_all times NVENC's send and receive separately: two lines a frame.
		const nv = S.power.m[`nvenc.${fps}`] ?? [];
		const perFrame = nv.length === 1200 ? nv.filter((_, i) => i % 2 === 0).map((v, i) => v + nv[2 * i + 1]) : nv;
		const r = rtt("power"), enc = med(perFrame.slice(20)), grab = med(S.power.m["grab.1080"]), dec = med(a.decode);
		const m2pFloor = grab + enc + r / 2 + dec;
		row("6 kwapp", `1080p${fps}: motion to photon (${a.fps} fps; grab ${grab?.toFixed(1)} + NVENC ${enc?.toFixed(1)} + RTT/2 ${(r / 2).toFixed(1)} + decode ${dec?.toFixed(1)})`, m2pFloor, a.m2p);
		row("6 kwapp", `1080p${fps}: input to photon (+ RTT/2 input + half a frame ${(500 / fps).toFixed(1)})`, m2pFloor + r / 2 + 500 / fps, a.i2p);
		row("6 kwapp", `1080p${fps}: drawn to encoded (node)`, grab + enc, a.encode);
		row("6 kwapp", `1080p${fps}: encoded to arrived / to decoded`, a.arrive?.median, a.deliver, { how: "arrived (floor col)" });
	}
	// (7)
	/** From the CLI's --node-stats: each node's swap reads (BLK_READ and BLK_READZ requests) and their mean size. */
	const blkReads = (Wk, n) => {
		const sec = (Wk?.nodeStats ?? "").split("[host] kwnode ").find((s) => s.startsWith(`${NODES[n].name} (lease`));
		if (!sec) return "";
		const reqs = [...sec.matchAll(/BLK_READZ?\s+(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0);
		const mib = Number(/swap: read ([\d.]+) MiB/.exec(sec)?.[1]);
		return reqs ? `; ${reqs} read requests, ${((mib * 1024) / reqs).toFixed(0)} KiB each` : "";
	};
	if (W && P) for (const n of Object.keys(NODES)) {
		const r = rtt(n), rnd = W.m[`swap.${n}.rand`];
		if (!rnd) continue;
		row("7 swap", `${NODES[n].name}: the whole run's swap reads${blkReads(W, n)}${WR ? `; readahead by cluster${blkReads(WR, n)}` : ""}`, undefined, undefined);
		const faults = rnd.filter((x) => x > 0.5 * r);
		row("7 swap", `${NODES[n].name}: page-in, random touch at page-cluster 0 (${faults.length} of ${rnd.length} faulted; ${W.k[`swap.${n}.randvm`]?.[0]})`, r, dist(faults), { how: "1 RTT" });
		for (const [k, Wk, label] of [["seq1", W, "seq1"], ["seq2", W, "seq2"], ["seq2", WR, "seq2, readahead by cluster"]]) {
			const s = Wk?.k[`swap.${n}.${k}`]?.[0];
			if (!s) continue;
			const v = Object.fromEntries(s.split(" ").map((x) => x.split("=")));
			const mbs = (Number(v.pswpin) * 4096) / 1e6 / (Number(v.ms) / 1000);
			const bw = med(P.nodes[n].iperf.down) / 8, req = (64 * 4096) / 1e6 / (r / 1000);
			row("7 swap", `${NODES[n].name}: sequential swap-in at page-cluster 6, ${label} (${s}), MB/s`, Math.min(bw, req), mbs, { unit: "MB/s", hb: true, how: `min(iperf3 ${bw.toFixed(0)}, 256 KiB per RTT ${req.toFixed(1)})` });
		}
	}
	// (8)
	if (H && P) for (const n of Object.keys(NODES)) {
		const name = NODES[n].name, rh = rtt("ipseity"), rhn = n === "ipseity" ? 0.1 : med(P.n2n.tcpEcho);
		const sp = spawnCost(n) ?? 0;
		row("8 head", `${name}: kwrun -n true in the guest through the head (direct ${med(G?.m[`kwrun.${name}`])?.toFixed(1)})`, rh + rhn + sp, dist(H.m[`head.${name}`]), { how: "RTT client-head + RTT head-node + spawn" });
		row("8 head", `${name}: start true from the Mac through the head (direct SDK ${med(P.nodes[n].sdkExec)?.toFixed(1)})`, rh + rhn + sp, dist(P.head.start[name]), { how: "RTT client-head + RTT head-node + spawn" });
	}
	if (H) row("8 head", "placed: kwrun -n true in the guest (head chose)", undefined, dist(H.m["head.placed"]));

	for (const x of rows) {
		if (x.floor !== undefined && x.real !== undefined) {
			x.over = x.higherBetter ? x.floor - x.real : x.real - x.floor;
			x.overPct = (100 * x.over) / x.floor;
		}
	}
	if (json) {
		console.log(JSON.stringify({ at: new Date().toISOString(), runs: { prim: P?.at, server: S?.at, frames: F?.at, traffic: T?.at, guest: G?.at, swap: W?.at, head: H?.at, app: A?.at }, rows }, null, 1));
		return;
	}
	const f = (v) => (v === undefined || Number.isNaN(v) ? "-" : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
	const head = ["path", "what", "floor", "real median", "p95", "n", "overhead", "%", "unit", "floor from"];
	const cells = rows.map((x) => [x.path, x.what + (x.note ? ` [${x.note}]` : ""), f(x.floor), f(x.real), f(x.p95), x.n ? String(x.n) : "-", f(x.over), x.overPct === undefined ? "-" : `${x.overPct.toFixed(0)}%`, x.unit, x.floorHow]);
	const width = head.map((h, i) => Math.min(i === 1 ? 110 : 40, Math.max(h.length, ...cells.map((c) => c[i].length))));
	const line = (c) => c.map((s, i) => ([2, 3, 4, 5, 6, 7].includes(i) ? s.padStart(width[i]) : s.padEnd(width[i]))).join("  ");
	console.log(line(head));
	for (const c of cells) console.log(line(c));
}

const SECTIONS = { prim, server, frames, traffic, guest: guestMain, swap: () => guestSwap(false), swapra: () => guestSwap(true), head: guestHead, app };
for (const s of sections) {
	if (s === "report") continue;
	if (!SECTIONS[s]) {
		console.error(`proof: no section ${s} (${Object.keys(SECTIONS).join(", ")}, report)`);
		process.exit(2);
	}
	const t0 = now();
	// The nodes are shared: their load average at the start and the end of each section goes with the results.
	// power-gpu's governor is powersave: idle, its cores sit at 800 MHz and short node work (a spawn) takes longer than under load.
	const loads = async () => ({
		mac: loadavg().map((x) => x.toFixed(2)).join(" "),
		...Object.fromEntries(await Promise.all(Object.keys(NODES).map(async (n) => [n, (await ssh(n, "echo $(cut -d' ' -f1-3 /proc/loadavg) $(awk '/MHz/{s+=$4;n++} END{printf \"%.0fMHz\", s/n}' /proc/cpuinfo)")).out.trim()]))),
	});
	const before = await loads();
	await SECTIONS[s]();
	save(`load-${s}${ON ? `-${ON}` : ""}`, { before, after: await loads() });
	log(`${s}: ${((now() - t0) / 1000).toFixed(0)} s`);
}
report();
process.exit(0);
