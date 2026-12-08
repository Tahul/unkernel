<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# node/bench

`chaos.mjs` (reliability), `proof.mjs` (performance) and the volume
scripts (`volumes.mjs`, `shared-two.mjs`, `volume-chaos.mjs`) are
described below; the other scripts here in [../README.md](../README.md)
(the file table) and [../head/README.md](../head/README.md).

## Reliability: fault injection (chaos.mjs)

`chaos.mjs` kills, cuts off and starves kwnode, kwhead and their clients
while guests use them, and checks what the guest sees, what is left on the
nodes, and what comes back. It runs from a checkout on a machine that
reaches both servers by `ssh ipseity`, `ssh power-gpu` (root) and over the
tailnet, with Node 24; nothing in it runs on demand in `pnpm test`.

```sh
node node/bench/chaos.mjs setup        # test kwnodes and a test kwhead, beside the deployed ones
node node/bench/chaos.mjs node --fault kill|part10|part60|netem --target power|ipseity [--work swap] [--reps N] [--guests K]
node node/bench/chaos.mjs head [--reps N] [--down 0.5,3,10]    # (c)
node node/bench/chaos.mjs vanish [--reps N] [--only guest,app]  # (d)
node node/bench/chaos.mjs nfs --how nodekill|guestkill [--reps N]
node node/bench/chaos.mjs exhaust [--only burst,streams,guest,full,oom]   # (e)
node node/bench/chaos.mjs soak [--minutes 120] [--session 15]  # (f)
node node/bench/chaos.mjs report [--since ISO]   # (a), (b) as tables
node node/bench/chaos.mjs teardown     # stops them all; /root/kwtest stays
KWCHAOS_HEAD=local ...                 # the test head runs this checkout's node/head (copied to /root/kwtest/app)
node --test test/chaos/*.test.ts       # the defects found, as regression tests
```

| File | What |
| --- | --- |
| `chaos.mjs` | the scenarios, their records (`/tmp/kwchaos/results/*.jsonl`, each guest's whole output in `logs/`) and `report` |
| `chaos-lib.mjs` | the test daemons, the faults, guests booted by `js/cli.ts`, the nodes' process trees |
| `chaos-guest.sh` | the guest side of (a) and (b): workloads in loops of checked iterations, then a recovery phase |
| `chaos-app.mjs` | a kwapp client (`openApp`, or `kwapp` through the head) for (d) and (f) |
| `../../test/chaos/` | regression tests for the defects fixed (below) |

**Isolation.** The test kwnodes are the deployed configs with another
`listen` port (ipseity 7471, power-gpu 7472), name (`t-ipseity`,
`t-power`) and token; ipseity's runs `/root/unkernel-final/zig-out/bin/kwnode`,
power-gpu's a copy at `/root/kwtest-kwnode`. The test head listens on
7475 with its own state (`/root/kwtest/head/state.json`) and lists the two
test nodes. Each runs as a transient systemd unit (`kwchaos-node`,
`kwchaos-head`), outside any login session. Tokens live
in `/tmp/kwchaos` (mode 600) and `/root/kwtest`; nothing prints them. A
partition is two iptables rules on the node's port (comment `kwchaos`)
with a systemd timer that removes them 30 s after the planned end; netem
sits in band 4 of a prio qdisc on `tailscale0` that only the node's
source port is filtered into (removed after 15 min in any case). Guest
programs and containers carry `kwchaos` in their argv or name. The
processes on a node are classed by their ancestors: under the test
kwnode, under another kwnode, a head's probe, or an orphan (no kwnode
above it).

**Guests.** Debian on this Mac (`js/cli.ts --distro debian --user root
--head <test head>`), 512 MiB, `--cpus 2 --node-cores 1`: CPU 2 is
t-power's core, CPU 3 t-ipseity's; swap `/dev/wdb` is t-power's, `wdc`
t-ipseity's; `/kw` is t-power's `nfs` service. The script reaches the
guest over 9p (`--mount`): typing a 9 KB script with `--input` stalled 2
boots of 2 in kwblk's probe of the first node disk (not chased further).
For (a) and (b) every workload is a loop of short iterations whose output
is checked, all at once on the node under test:

| Workload | One iteration |
| --- | --- |
| cpu | `taskset -c CPU` a 3000-step shell loop on the node's core |
| kwrun | `kwrun -n --on NODE` a sum, through the head |
| docker | `docker --context NODE run --rm alpine` a sum |
| nfs | 256 KiB written to `/kw` with fsync, caches dropped, compared |
| gpu | the guest's Vulkan port (vsock 1018): a hello and its answer (perl) |
| smi | `nvidia-smi -L` (the node's gpu_smi stream) |
| swap (`--work swap`) | a 440 MB perl hog on a local CPU in a 512 MiB guest, its pages checked at random, the node's swap the only one |

Without `--work swap` the guest turns swap off (a lost swap takes the
guest down, below). Three seconds after every workload did an iteration
the fault comes; the loops stop at `P1` (50-110 s); one that has not
ended 15 s later is HUNG (its processes' states are kept). Then the
recovery phase runs one iteration of each, and of `kwrun`, `docker` on
the other node and a local CPU (`*_other`, `cpu_local`), 60 s at most.
Times are the host's receipt of the guest's lines, from the fault.

### Results (2026-12-07)

The Mac (M-series, Node 24.23.0) 5-8 ms from power-gpu, 23 ms from
ipseity; the head on ipseity, 21 ms from power-gpu. Rates are runs out of
runs; times are ms after the fault, median and max.

**(a) kwnode kill -9** (restarted 10.3-10.8 s later):

| Workload | t-power killed (8 guest runs) | t-ipseity killed (6) | After the restart |
| --- | --- | --- | --- |
| cpu | SIGILL (132) 8/8, 46/51 ms | 132 6/6, 90/91 ms | SIGILL again 14/14: no hotplug, the CPU stays lost |
| kwrun (head) | 255 "program N lost: the stream from kwnode t-power ended" 6/8, 60/69 ms (the 2 runs before the fix: status 1, defect 1) | 255 6/6, 94/96 ms | works 14/14 (the head reconnects about 5 s after the node is back) |
| docker | 125 "error waiting for container: unexpected EOF" 8/8, 66/87 ms | 125 6/6, 99/100 ms | 125 "Cannot connect to the Docker daemon" 14/14, until a reboot |
| nfs | **HUNG 8/8** (dd or cmp in D state) | (t-ipseity serves no /kw) | **HUNG 8/8** |
| gpu | 255 (EOF) 8/8, 127/282 ms | | 255 or 141 (EPIPE) 8/8 |
| smi | 1 "the node closed the connection" 8/8, 49/55 ms | | 1 "the connection is closed" 8/8 |
| the other node, a local CPU | | | work 14/14 |
| swap (`--work swap`) | **kernel panic 3/3**, 15 ms after the first failed read | **panic 1/2, guest wedged 1/2** | |

After each run, 30 s later: no program of the guest's left on the node,
no container (the `--rm` ones ended by themselves).

The panic is "Attempted to kill init! exitcode=0x00000007": under memory
pressure part of PID 1's memory is on the node's swap, a swap-in fails
(EIO), and PID 1 gets SIGBUS. The wedged guest printed swap I/O errors
for 6 minutes without finishing a command.

**(b) partitions and netem** (iptables DROP of the node's port both ways:
the guest's and the head's traffic; netem: `delay 100ms 20ms loss 5%` of
what the node sends, 60 s):

| | 10 s, t-power (6 runs) | 10 s, t-ipseity (4) | 60 s, t-power (6) | 60 s, t-ipseity (4) | netem 60 s, t-power (4) |
| --- | --- | --- | --- | --- | --- |
| cpu | ok 6/6 | ok 4/4 | SIGILL 6/6, 18/35 s | SIGILL 4/4, 39/39 s | ok 4/4 |
| kwrun | ok 4/6; "kwhead: closed" (status 1) 2/6 at 13.4 s | ok 2/4; lost 2/4 at 14.2 s | lost 6/6, 17/19 s | lost 4/4, 17 s | ok 4/4 |
| docker | ok 6/6 | ok 4/4 | 125 6/6, 20/31 s | 125 4/4, 61 s (at the heal) | ok 4/4 |
| nfs | ok 6/6 | | HUNG 6/6 | | ok 4/4 |
| gpu, smi | ok 6/6 | | fail 6/6, 20/31 s | | ok 4/4 |
| swap | ok 2/2 | | panic 1/1 | | |
| recovery | all 0 | all 0 | as after a kill (kwrun works, the rest not) | the same | all 0 |

- A 60 s partition is a node loss. The node ends the sessions at its
  25 s user timeout; this Mac's TCP gives up on a connection with unacked
  data after 16-39 s (longer on the longer path), which is when the guest
  sees it; a connection with nothing in flight (docker waiting for its
  container) learns it only at the heal, from the node's reset.
- The head drops a node after three late polls (15 s, observed 17-19 s
  after the cut) and connects again 0.1-0.4 s after the heal. A 10 s
  partition also made it drop the node in 3 of 7 runs: TCP's retransmit
  backoff outlasted the cut, the third poll ran out 3.3 s after the heal
  (2 runs), or the node closed the head's connection (1 run); the
  programs it held were lost. "kwhead: closed" is a start whose EXEC
  stream was opening when the head closed its node connection.
- One guest of 6 (60 s, t-power) did not power off: its script ended,
  then `poweroff -f` hung for 5 minutes (consistent with its `sync()`
  waiting on the dead /kw), while the SDK refused the NFS client's
  reconnects every second.

**(c) kwhead kill -9** under 4 programs (`always` placed, `always` pinned
that ignores SIGHUP, `on-failure` exiting 7, a plain detached one), with
short programs started every 30 ms up to the kill, down 0.5, 3 or 10 s,
6 runs: the registry came back 6/6 (no `state.json.corrupt-*`), the
supervised programs ran again 4.8-4.9 s after the head listened (6/6),
the plain one was `lost` (6/6), no program ever ran twice at once
(sampled every 250 ms on both nodes, 6/6), attach to a supervised one gave
its new output (6/6), and none was left after `--kill` (6/6). But program
ids were reused once (defect 4).

**(d) the client goes** (3 runs each; "gone": no process of it on the
node):

| Client | What runs | Gone after |
| --- | --- | --- |
| guest (CLI SIGKILLed), kwrun through the head | an owned program | 61-69 ms (before the fix, a client SIGKILLed or SIGTERMed: still running 40 s later, 3/3; defect 2) |
| the same | an owned program that ignores SIGHUP | 5.47-5.73 s (SIGKILL at 5 s; before the fix: still running after 30 s) |
| guest, kwrun straight to the node | the same two | 72-86 ms; 5.48-5.52 s |
| guest, `docker run` attached | `alpine sleep 600` | still running after 30 s 3/3 (Docker: a container outlives its client) |
| the same | `docker run --rm` | still running after 30 s 3/3 |
| the same | `docker run -i --rm`, stdin from the guest | gone 3/3 (its stdin ended) |
| kwapp client (`openApp`), SIGTERM or SIGKILL | kwapp, Xvfb, vkcube, ffmpeg | 1.09-1.15 s, 6/6 |
| kwapp client SIGSTOPped | the same | 26.5 s 3/3 (the node's 25 s user timeout: frames unacked) |
| kwapp client cut off (iptables) | the same | 26.1-26.6 s 3/3 |
| kwapp's node killed | the same | 1.15-1.16 s 3/3 (PDEATHSIG, bwrap `--die-with-parent`) |
| a program's node killed (2026-12-07, the zygote) | `sh` ignoring HUP and TERM, in `sleep 600` | 49 ms (the zygote's socket ends; each program's init dies with it, PDEATHSIG, and its PID namespace with the init) |
| kwapp through the head, client SIGKILLed | the same | 1.09-1.12 s 3/3 (with the fix) |

After each, `nvidia-smi --query-compute-apps` listed only the deployed
Vulkan relay's Chromium GPU process (the same pid throughout). The stray vkcube seen earlier on 2026-12-07 was not reproduced: its
logs are gone (the test kwnode on :7449 logs no times), and the paths
above all end it. Two ways remain in which a program outlives its user:
a client that stays connected but no longer uses it (no idle timeout,
by design), and, before the fix, any program owned through the head.
power-gpu's `/usr/local/bin/kwapp` was mode 644 (changed 04:15 UTC):
`kwapp` exits 126 from any guest. The runs used an executable copy in
`/kw/home/root/chaos/bin`.

**/kw after a guest's NFS client vanished** (`nfs`, 2 runs each of the
node killed and the guest killed, the guest holding a file open and
writing; ipseity's stat, read and append of the same files every second,
and the head starting programs in a new directory there every 3 s): no
stall from the fault. ipseity's /kw stalled 7.0-7.4 s about every 69 s
with no fault at all (a 150 s baseline: at 12.6, 81.8, 150.8 s); that
made 2 of 40 head starts per run take 4.5-7.5 s (the head's `mkdir -p`).
The cause was the link, not NFS (fixed: node/README.md, kwmesh).
One start with `--on t-ipseity` got "no answer within 30000 ms" at
05:06: power-gpu, ipseity's NFS server, was rebooting then (below), and
the head's `mkdir -p` in ipseity's /kw waited.

**(e) exhaustion:**

| Test | Result |
| --- | --- |
| 1000 `kwrun` at once through the head, 20 clients | 391 ok, 609 refused ("cannot start the process"), 6.0 s, at the nodes' default `RLIMIT_NOFILE` 1024 (defect 5); with `LimitNOFILE=65536`: 1000/1000 correct, 13.4 s, p50 7.4 s, p95 13.3 s |
| the same, 1 client (2 runs) | 180 and 200 ok, the rest "more than 64 requests in flight" (the head's limit per client) |
| 1000 `kwrun &` in one guest | 646 ok, 354 "more than 64 requests in flight" (one head connection per guest) |
| 100, 100, 300 SERVICE streams on one connection, 20 × 64 KiB echoed each | all ok, 45 MB/s echoed |
| 100 TCP connections from one guest to a node's port | 100/100 ok |
| a full /kw (64 MiB ext4 at `/srv/kw/.kwchaos-full`, exported to loopback for the test only) | `dd` fails with ENOSPC at fsync after the guest's page cache took 399 MiB (12-14 s); a file that still fits is intact; the next writes fail at close and fsync (0 bytes on the server); a program on the node gets ENOSPC; the rest of /kw works; after `rm` writes work |
| an EXEC program allocating 3 GiB | the sandbox has no memory limit: on the deployed nodes the host's OOM killer decides. With `MemoryMax=2G` on the test unit: the program SIGKILLed (head: killed 9) in 1.4 s, kwnode alive, the next program ran; systemd's default `OOMPolicy=stop` stops the whole unit (kwnode too), so such a unit needs `OOMPolicy=continue` |

After each burst, 15 s later, the nodes' threads and descriptors were
back to their idle counts (24 and 9 on t-power) and no program was left.

**(f) soak**, 120 min (07:20-09:21 UTC; the test head with the fix of
defect 2): 8 guest sessions of 15 min back to back, each looping every
~5 s over kwrun on each node and placed (a sum checked), a pipeline on
each remote CPU (`seq | sort -rn | md5sum` against the local result),
`docker run` alternating nodes, 1 MiB to /kw and back, nvidia-smi, and
every third round the 400 MB swap hog (both nodes' swap); kwapp vkcube
for 20 s every 3 min (≥600 frames, its processes gone within 15 s of the
close); 100 programs through the head from 4 clients every 5 min. The
daemons' resident memory, threads and descriptors every 60 s (119
samples).

| Check | ok / runs |
| --- | --- |
| guest sessions powered off cleanly | 8/8 |
| kwrun on t-power, on t-ipseity | 143/143, 143/143 |
| kwrun placed | 142/143 (one: both nodes' lookups of `sh` ran out of their 5 s, during a burst) |
| remote CPU pipelines, t-power and t-ipseity | 143/143, 143/143 |
| docker run, t-power and t-ipseity | 69/69, 74/74 |
| /kw write and read back | 143/143 |
| nvidia-smi | 143/143 |
| swap hog (pages checked) | 46/46 |
| kwapp sessions | 40/40 |
| bursts of 100 programs | 24/24 (2400 programs) |

| Daemon | Resident memory, MB | Threads | Descriptors |
| --- | --- | --- | --- |
| t-power kwnode | idle 101 → 112 at the end; 445-487 at each session's peak, back to 112-143 between | 24-125, 24 at the end | 10-227, 10 at the end |
| t-ipseity kwnode | idle 63 → 77; peaks 364-437 | 12-113, 12 at the end | 10-410, 10 at the end |
| test kwhead | 100-117 | 7 | 24-29 |

None grew monotonically; the nodes' memory rises within a session (the
lease's swap store and page copies) and goes at its end. The peaks on
t-ipseity drifted from 364 to 437 MB over the 8 sessions while its
troughs did not: 2 h does not tell a slow leak there from noise.

### Defects

1. **kwrun through a head crashed on a lost or failed program**
   (`js/core/kwnode/commands/kwrun-head.ts`, run and `--attach`):
   `status()` writes the reason with `say()`, which takes stderr's
   writer, while `output()` still held both writers (released in
   `finally`, after `status()`): "kwrun: Invalid state: WritableStream is
   locked", status 1, the reason lost. Fixed: the writers are released
   before `status()`. `test/chaos/kwrun-head.test.ts` failed 2/2 before,
   passes after.
2. **kwhead never noticed a client that went without a close frame**
   (`node/head/ws.ts`): `http.Server`'s sockets are half-open, the FIN
   left the socket in CLOSE-WAIT and unread (so a later reset was not
   seen either), the session never closed: the programs the client owned
   ran on (2 runs: 3.3 and 6.8 min, until their node or the head went),
   the client stayed counted as attached, its descriptor leaked. A guest
   that powers off closes with a close frame; one whose process is killed
   or crashes (a CLI killed, a page's renderer gone) does not. Fixed: at `end`
   the head ends its side. `test/chaos/head-halfclose.test.ts` failed
   2/2 before, passes after; live, owned programs went in 1.6-9.1 s
   (3/3) and the (d) rows above.
3. **A lost node's services hang the guest** (`js/core/kwnode/`,
   `service.ts`, `network.ts`, `nodes.ts`): nodes attach at boot only,
   so after a node is lost (kill, or a partition over ~20 s) the guest's
   `/kw` (an NFSv4 `hard` mount through that node's `nfs` stream) blocks
   every process that touches it, for good, also after the node is back
   (14/14 runs), and can keep `poweroff -f` from finishing (1 run). GPU,
   nvidia-smi and Docker fail at once but do not come back either.
   Proposed: connect to the node again (with backoff) and lease again
   for its services, as the head does; until then, a `soft` mount
   (`timeo`, `retrans`) would turn the hang into EIO.
4. **Program ids reused after a head kill -9** (`node/head/registry.ts`):
   the registry is saved 100 ms after a change, so ids handed out in
   that window are handed out again by the next head (id 853 twice,
   06:35:27 and 06:36:17; 1 of 6 runs). A client that kept the first id
   (`kwrun --wait 853`) then follows another program. Proposed: save
   `next` before answering a start, or reserve ids ahead (save `next +
   64` and hand out up to it).
5. **kwnode runs out of descriptors at a few hundred programs**
   (`node/src/main.zig`): it keeps the soft `RLIMIT_NOFILE` it gets
   (1024 on both deployed nodes, hard limit 1048576), and each EXEC
   program takes several pipes and a pidfd, a node connection one
   socket (t-ipseity held 410 descriptors during a burst of 100 programs
   over the two nodes: about 8 a program). PROTOCOL.md's 1024
   connections cannot be reached.
   Proposed: raise the soft limit to the hard one at start (or
   `LimitNOFILE=` in the service). The head's lookups add to it: N
   placements of a command at once run N lookups per node
   (`node/head/resolve.ts`, no lookup in flight shared).
6. **A lost swap takes the guest down** (the SDK's `NodeSwapDisk`, the
   guest kernel): 4 panics and 1 wedged guest in 5 node kills, 1 panic in
   1 partition of 60 s, under memory pressure. node/README.md says the
   processes whose pages were there go; PID 1 is one of them. Fixed
   (node/README.md, Remote memory): PID 1's memory is locked
   (`kw.lock_init`) and the SDK turns the lost node's swap off; 4 of 4
   guests kept running after a node kill under memory pressure.
7. **power-gpu's `/usr/local/bin/kwapp` is not executable** (mode 644
   since 04:15 UTC): every guest's `kwapp` exits 126 there. Not changed
   here (deployed state): `chmod 755`.

power-gpu rebooted at 05:05:25 UTC during the first runs (logind: "The
system will reboot now!", a request through logind whose origin the
journal does not keep; nothing in this harness reboots). It took the
deployed kwnode with it, which was started again at 05:07:59 inside a
tmux of `user@0.service` (root has `Linger=no`): a system unit would
survive the user manager's stop. The runs before 05:08 are left out of
the tables.

Also seen, by design or out of scope: a lost remote CPU stays lost
(SIGILL, no hotplug); a 10 s partition can lose the head's programs (its
3-poll rule against TCP's backoff); the guest's `gl` forwarder retries a
lost node every second for ever (one log line each); Docker containers
outlive the CLI that started them. ipseity's /kw stalls (7 s every 69 s)
were Tailscale routing itself through the kw mesh, fixed since
(node/README.md, kwmesh).

### Not proven

- Guest Vulkan and GL programs: the probe is the ICD's hello over the
  guest's vsock port (no prepared Vulkan disk); a real program's
  behaviour at a lost device is not run.
- Rates come from 4-8 runs per cell (2-6 for the rarer ones): enough to
  tell always from never, not to bound a rare failure.
- The Mac's TCP sets when a cut-off guest notices; a browser on another
  OS, or a client with nothing in flight, may notice much later.
- The EXEC OOM case with no limit (the deployed setup) was not run: it
  would let the host's OOM killer loose on shared servers.
- The fixes for defects 1 and 2 ran on the test head and the Mac's SDK;
  the deployed head and pages do not have them yet.

## Performance: floors and overheads (proof.mjs)

`proof.mjs` measures each path a guest or client takes to the nodes
against its floor: what the network and the server allow, from measured
primitives, before any of unkernel's code runs. It runs from this Mac
(Node 24) with `ssh ipseity` and `ssh power-gpu` as root and the URLs in
`/tmp/kwnode-url` (ipseity), `/tmp/kwnode-url-gpu` (power-gpu) and
`/tmp/kwhead-url`; it prints no token and leaves nothing on the nodes
(its containers, files and servers are removed at the end of each
section).

```sh
node node/bench/proof.mjs prim server frames traffic guest swap swapra head app   # all, about 45 min
node node/bench/proof.mjs server --on power     # one node's part of server, frames or traffic, kept beside the other's
node node/bench/proof.mjs [--json]              # the table (or its rows) from what is stored
```

| Section | What | Floor primitives it gives |
| --- | --- | --- |
| `prim` | from the Mac: ICMP and `tailscale ping`, a raw TCP echo (64 B, `TCP_NODELAY`, a Node server on the node's tailnet address), iperf3 5 s × 3 each way; kwnode PING frames, EXEC of `true` through the SDK (OPEN→OPENED timed), `ssh true` (new connection, and over a master); the head's `start` of `true` per node; ipseity to power-gpu (ICMP, TCP echo, iperf3) | RTT, bandwidth |
| `server` | on each node: `true`, `setpriv … env -i true` and kwnode's exact bwrap command line (`node/src/sandbox.zig`) spawned 30 times, and bwrap with only `/usr`, plus `--proc`, plus `--dev`; sha256 of 1 GiB and `seq 2M \| awk` natively; 1 GiB `dd` (write `conv=fsync`, read `iflag=direct`), fio random 4 KiB reads at queue depth 1 (`O_DIRECT`, 8 s), create/stat/unlink of 1000 files, on the local disk and on `/kw`; NFS RPCs per file (`/proc/net/rpc/nfs`); `docker run --rm alpine true` × 10 and sha256 of 1 GiB in alpine × 3; on power-gpu NVENC per frame with kwapp's settings on an Xvfb screen (`-benchmark_all`, 600 frames at 60 and 120 fps) and an x11grab grab at an unpaced rate | spawn, compute, disk, Docker, encode |
| `frames` | `frames.mjs` from the Mac: RUN/EVENT round trips of a one-instruction guest (raw TCP, no kernel), swap store throughput (256 KiB × 16 in flight) | the protocol without a guest |
| `traffic` | `traffic.mjs --only syscalls,fork-exec,compute` on each node: a guest's time split into preparing RUNs, node execution (its STATS), network plus node, and the rest | where a guest's time goes |
| `guest` | Debian with both nodes (`--node power-gpu --node ipseity --node-cores 1`, CPU 2 power-gpu's core, CPU 3 ipseity's), `/kw` through power-gpu: clock_gettime back to back on each CPU (300 samples; with no Time::HiRes in Debian's perl-base each clock read is a syscall, so two reads are one syscall round trip apart); `kwrun -n --on N true` × 30, sha256 and awk through kwrun × 3; on `/kw` 128 MiB `dd` × 2 (write `conv=fsync`; read after `drop_caches`, and `O_DIRECT`), 500 random 4 KiB `O_DIRECT` reads, create/stat/cold stat/unlink of 1000 files with their RPC counts; the kw network (an alpine container at 10.88.1.250 and 10.88.2.250 with a TCP echo, HTTP of 64 MiB and iperf3 in its network namespace): 200 echoes and 3 downloads each, then container to container from power-gpu's; Docker as in `server` from the guest | |
| `swap`, `swapra` | Debian in 256 MiB, each node's swap alone in turn, a 384 MiB perl buffer of incompressible pages on a local CPU: a sequential pass (page-cluster 6), 1500 random touches at page-cluster 0 (each fault one swap read; resident pages are left out of the latency), a second sequential pass; `swapra` the same with the kernel's readahead by cluster (`/sys/kernel/mm/swap/vma_ra_enabled` false) | |
| `head` | Debian through the head (`--head`, no node cores): `kwrun -n --on N true` × 30 per node and placed | |
| `app` | `app.mjs --probe` 25 s at 1920x1080, 60 and 120 fps, then the received stream decoded alone on the Mac with one thread (`-benchmark`, wall time per frame) | decode |

Each section stores its samples in `/tmp/kwproof/SECTION.json` and the
nodes' and the Mac's load averages (and the nodes' mean clock) before and
after in `load-SECTION.json`. Times are medians and p95 of the samples
(n given); overhead = real − floor (for rates, floor − real), and % of the
floor. The floors: a round trip is the raw TCP echo's median; EXEC is 1
round trip plus the node's sandbox spawn; NFS operations are their RPC
count times the round trip plus the server's own cost; motion to photon
is grab + NVENC + half the round trip + decode; input to photon adds half
a round trip for the key and half a frame interval (the grab's mean wait).

### Conditions (2026-12-07)

The Mac: M4 Pro (14 cores), load average 6-16 from other work
throughout. power-gpu: 5.0 ms (ICMP 5.4, TCP echo 4.95, p95 8.3) over
Tailscale on the LAN, iperf3 377 Mbit/s up and 401 down. ipseity: 25.1 ms
(direct IPv6), 196 up and 395 down; ipseity to power-gpu 21.1 ms (TCP
echo), 651 Mbit/s one way and 830 the other. The head's round trip to
power-gpu 21.2 ms, to ipseity 0.2.

power-gpu was not quiet: it rebooted at about 11:08 UTC (another
session), then ran GitHub Actions jobs (load average 20-45 on 20 threads)
until about 12:50; its CPU governor is `powersave`, so idle its cores sit
at 800 MHz and short work on the node (a spawn, the NFS server's reply)
is slower idle than loaded: bwrap's spawn took 8.9 ms at load 5-20 and
16.9 ms idle. Two runs are reported: **B** (12:56-13:31 UTC, power-gpu
idle at 800-880 MHz, ipseity load 1-3; what `/tmp/kwproof` holds and the
tables below show first) and **A** (11:30-12:50 UTC, power-gpu under that
CI load), where they differ. The guest Vulkan relay on power-gpu has no
WebGPU adapter since today's driver upgrade (580.196): its path was not
measured. kwapp (NVENC) was.

### Results

**(1) Remote CPU: a RUN round trip against the network's.**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| power-gpu: kwnode PING frame (SDK, 100) | 4.95 | 4.94 | 8.4 | 0 | |
| power-gpu: RUN/EVENT, 1-instruction guest, no kernel (frames.mjs, mean) | 4.95 | 5.92 | | +0.97 (mean against a median; echo mean 5.67 in A) | 7.98 under load |
| power-gpu: a syscall round trip in the guest, its core (300) | 4.95 | 7.04 | 15.0 | +2.1 (42%) | 5.64, p95 9.4 (+0.5) |
| power-gpu: traffic.mjs, 4000 syscalls: ms per RUN (4654 RUNs) | 4.95 | 7.38 | | +2.4 (49%) | 7.26 |
| ipseity: kwnode PING | 25.1 | 25.2 | 27.7 | +0.1 | |
| ipseity: RUN/EVENT, no kernel (mean) | 25.1 | 26.0 | | +0.9 | |
| ipseity: a syscall round trip in the guest (300) | 25.1 | 26.1 | 67 | +1.0 (4%) | 25.9 |
| ipseity: traffic.mjs, ms per RUN (4646 RUNs) | 25.1 | 26.5 | | +1.4 (6%) | |

traffic.mjs's split of the 4000 syscalls on power-gpu: 34.6 s wall, of
which 34.2 s waiting for the node minus its execution (network and node),
0.18 s executing on the node, 0.08 s preparing RUNs, 0.13 s the rest; 4244
syscall and 410 fault events for 4654 RUNs (1.16 per syscall). ipseity:
123.3 s, 122.95 s of it network and node.

Verdict: architectural in its count, implementation in its excess. A
syscall on a remote CPU is one round trip (the kernel is on the Mac): 1.16
RUNs per syscall. The node and the wire are at the floor (PING frames
equal the TCP echo; a kernel-less RUN is within 1 ms of it). The excess,
1.0-2.4 ms per RUN, appears only with the guest: it is on the Mac (the
CLI's WebSocket connection and the kernel worker's wait for EVENT, on a
Mac at load 6-16), and the same ~2 ms per request shows up in NFS reads
and swap page-ins below. Not split further here. Proposal: timestamps at
the SDK's send and receive of each RUN and EVENT and the node's (STATS)
to split the Mac's side from the wire; try the raw TCP transport (the
node serves both on one port) for remote CPUs in Node.

**(2) kwrun: start, against EXEC's floor and ssh; throughput.**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| power-gpu: the node's sandbox spawn, `true` (kwnode's bwrap+setpriv+env) | 0.39 (plain `true`) | 16.9 | 30.6 | +16.5 | 8.9-11.4 |
| power-gpu: EXEC `true` from the Mac, SDK (OPEN→OPENED 5.7) | 21.7 (1 RTT + spawn) | 41.2 | 52.8 | +19.5 (90%) | 24.3-27.3 (floor 14-16.5) |
| power-gpu: `kwrun -n true` in the guest | 21.7 | 48.8 | 60.4 | +27.2 | 40.4 |
| power-gpu: `ssh true`, new / over a master | | 295 / 25.2 | | | 182-207 / 18.9-21.6 |
| power-gpu: sha256 of 1 GiB, kwrun / native | 569 | 632 | | +62 (11%) | 838 / 630 |
| power-gpu: `seq 2M \| awk`, kwrun / native | 206 | 236 | | +30 (15%) | 354 / 271 |
| ipseity: sandbox spawn | 0.69 | 25.1 | 28.5 | +24.4 | 25.1 |
| ipseity: EXEC `true` from the Mac (OPEN→OPENED 25.6) | 50.0 | 78.9 | 83.7 | +28.9 (58%) | 68.9 |
| ipseity: `kwrun -n true` in the guest | 50.0 | 86.1 | 104 | +36.1 | 83.2 |
| ipseity: `ssh true`, new / over a master | | 421 / 61.9 | | | 373 / 51.4 |
| ipseity: sha256 of 1 GiB, kwrun / native | 2960 | 3042 | | +82 (3%) | |
| ipseity: `seq 2M \| awk`, kwrun / native | 547 | 653 | | +106 (19%) | |

The spawn, step by step (medians of 30, B): `unshare -m true` 0.85 ms on
power-gpu and 1.48 on ipseity; bwrap with `/usr` alone 3.67 and 4.81;
`--proc /proc` 10.7 and 10.3; `--dev /dev` 11.2 and 12.7; kwnode's whole
command line 16.9 and 25.1; `setpriv … env -i true` alone 1.5 and 3.2.
Each mount bwrap makes costs 0.5-7 ms (ipseity has 160 mounts in its
namespace, power-gpu 87).

EXEC from the Mac is 2 round trips plus the spawn plus a few ms: power-gpu
9.9 + 16.9 + 14 (B) or 10 + 9 + 5 (A), ipseity 50 + 25 + 4. In the guest,
`kwrun` adds 7-16 ms over the SDK's EXEC on both nodes, of which a no-op
host command (`kwrun --help`: the guest's exec of the shim and the host's
answer) is 3.9 ms; the rest (3-12 ms) is not split. Compute through
kwrun runs at native speed: sha256 and awk exceed native by about one
`kwrun true`.

Verdict: three overheads, all implementation. (a) The extra round trip:
the client waited for OPENED before sending the request (5 ms here, 25 ms
to ipseity). Fixed: the request follows the OPEN at once (a refusal still
comes as ERROR), 1 round trip instead of 2; after it (2026-12-07) EXEC of
`true` from the Mac is ping + spawn, power-gpu 5.2 + 9.8 ms, ipseity
25.2 + 27.4 ms, and `test/kwnode-live.test.ts` holds it under 2 round
trips at a simulated 300 ms. (b) The sandbox: 9-25 ms per program for mount
namespace set-up repeated each time. Fixed: the sandbox is built once per
node and its zygote starts each program (node/README.md, Remote
execution); the spawn is now 1.5 ms on power-gpu and 2.1 ms on ipseity
(2026-12-07). Of ipseity's 27 ms, 21 were one NFS round trip for the
program's chdir into `/kw`: the NFS access cache ignores entries older
than a process's "login", and each program, a child of root, was one;
the zygote runs as kwuser now. (c) The guest's
3-12 ms unsplit: proposal: timestamps in kwrun's host command (stream
opened, exit received, output closed, command returned). Against ssh:
kwrun is 5-6x faster than a new ssh connection and 1.4-2x slower than
ssh over an existing master (2 round trips and no sandbox); with (a) and
(b) it would be about 1 round trip + 3 ms, below ssh's.

**(3) /kw: NFS from the guest and from ipseity, against local disk and the link.**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| power-gpu local disk: 1 GiB write `conv=fsync` / read `O_DIRECT`, MB/s | | 2867 / 5025 | | | |
| power-gpu `/kw` (bind mount): write / read, MB/s | | 2855 / 5090 | | | |
| power-gpu: random 4 KiB read QD1, local / `/kw` (fio) | | 0.01 / 0.01 ms (87k, 86k IOPS) | 0.02 | | |
| power-gpu: create / stat / unlink, ms per file | | 0.02 / 0.00 / 0.01 | | | create or unlink + fsync of the directory: 2.9 ms |
| ipseity local disk: write / read, MB/s | | 129 / 579 | | | |
| ipseity `/kw` (kernel NFS client): write / read `O_DIRECT`, MB/s | 81-104 (the link, iperf3) | 81.7 / 20.5 | | write at the link; read: one 1 MiB `O_DIRECT` read per round trip and its transfer | |
| ipseity `/kw`: random 4 KiB read QD1 (fio / perl) | 21.1 (RTT to power-gpu) | 21.1 / 21.0 | 21.9 | 0 | |
| ipseity `/kw`: create / unlink, ms per file (2.0 RPCs each) | 42.2 + 2.9 | 52.8 / 53.3 | | +8 (17%) | 53.4 / 52.8 |
| guest `/kw`: write 128 MiB `conv=fsync`, MB/s | 47.1 (iperf3 up) | 34.2 | | −13 (28%) | 42.7 (−5%) |
| guest `/kw`: read 128 MiB after `drop_caches`, MB/s | 50.1 (iperf3 down; server cache hot) | 19.9 (`O_DIRECT` 28.3) | | −30 (60%) | 48.4 (−6%), `O_DIRECT` 37.5 |
| guest `/kw`: random 4 KiB read `O_DIRECT` (1.00 RPC each) | 4.96 | 7.43 | 11.2 | +2.5 (50%) | 7.42 |
| guest `/kw`: create (1.00 RPC: a delegation, no CLOSE) | 4.98 + 2.9 | 9.36 | | +1.5 | 9.43 |
| guest `/kw`: stat, warm (0 RPCs) / cold after `drop_caches` (2.01 RPCs) | 0.01 / 4.96 | 0.01 / 6.27 | | 0 / +1.3 | 6.15 |
| guest `/kw`: unlink (2.00 RPCs) | 9.9 + 2.9 | 23.3 | | +10.5 | 21.3 |

The kernel NFS client on ipseity is at the floor (a 4 KiB read is one
round trip to power-gpu, 0.0 ms over), and its creates and unlinks cost 2
RPCs each plus the server's synchronous commit. The guest's NFS goes
through power-gpu's kwnode (`nfs` SERVICE stream) and the SDK's TCP
stack: each request costs ~2.5 ms over its round trips (as a RUN does),
and its sequential rates depend on the Mac's and power-gpu's state: 43/48
MB/s in A (within 6% of the link), 34/20 MB/s in B (power-gpu idle, Mac
at load 12-16). One earlier boot (11:38) moved 4.3 MB/s written and 2.5
read and its node connection was then declared lost (below).

Verdict: metadata is architectural: NFS replies after the server has
committed a create or remove to disk (`sync` export: 2.9 ms on power-gpu's
ext4 per operation, measured with fsync of the directory), and a remove
of a file with a delegation costs 2 RPCs (the delegation's return, then
REMOVE). The ~2.5 ms per request and the B throughput drop are
implementation on the guest's side (as in (1)); not split here.

**(4) Docker: container start and compute from the guest.**

| | floor (server) | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| power-gpu: `docker run --rm alpine true` | 269 | 662 | 729 | +393 | 643 against 352 |
| power-gpu: sha256 of 1 GiB in alpine (busybox) | 3771 | 4252 | 4714 | +481 (13%) | 3864 (+93) |
| ipseity: `docker run --rm alpine true` | 280 | 613 | 705 | +333 (119%) | 618 against 283 |
| ipseity: sha256 of 1 GiB in alpine | 9673 | 10254 | 10278 | +581 (6%) | |
| the CLI alone in the guest (`docker context show`) | | 149 | | | 123 |

On the server, `docker run --rm alpine true` varied from 269 to 491 ms
over the day on power-gpu (491 at 12:55 by hand, idle). From the guest it
adds the CLI's start in the emulated guest (123-149 ms) and about 7 round
trips to ipseity ((613 − 280 − 149) / 25.1); on power-gpu the server's own
variation is larger than the 5 ms round trips. The container then runs as
one started on the server (its sha256 within the start's overhead).

Verdict: the round trips are architectural (the Docker API's sequential
requests: create, attach, start, wait, each over the SERVICE stream); the
CLI's 123-149 ms is the cost of a Go binary's start in kwemu
(implementation of the guest CPU, outside kwnode).

**(5) The kw network.**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| guest → power-gpu's container, 64 B echo (through power-gpu's node) | 4.95 (Mac to power-gpu) | 6.59 | 85.9 | +1.6 (33%) | 5.83 (+0.7) |
| guest → ipseity's container (power-gpu's node, then the mesh) | 26.0 (+ power-gpu to ipseity) | 28.2 | 112 | +2.2 (8%) | 27.5 (+1.5) |
| connect, power-gpu's / ipseity's container | 4.95 / 26.0 | 202 / 52.9 (one each) | | | 8.2 / 31.5 |
| guest ← 64 MiB HTTP, power-gpu's / ipseity's container, MB/s | 50.1 (iperf3 down) | 16.1 / 16.8 | | −34 (68%) | 49.7 / 42.7 (−1% / −15%) |
| container → container, ICMP (power-gpu's to ipseity's) | 20.8 (node to node) | 21.7 | 24.3 | +0.9 | |
| container → container, 64 B TCP echo | 21.1 | 21.9 | 23.9 | +0.8 (4%) | |
| container → container iperf3, power-gpu → ipseity, Mbit/s | 651 | 627 | | −4% | |
| the same, ipseity → power-gpu, Mbit/s | 830 | 455 | | −45% | |

Verdict: between containers the mesh is at the floor in latency (WireGuard
inside Tailscale: +0.8 ms) and in one direction; ipseity → power-gpu
loses 45%, the second encryption on the busy ipseity (node/README.md,
Network). From the guest each connection pays one round trip for the
stream's OPEN before its own TCP handshake (architectural for a stream
per connection: connect 8.2 ms in A, 1.7 round trips); per request the
same ~1-2 ms as in (1); throughput reached the link in A and a third of
it in B, as /kw did: the guest's TCP stack on a loaded Mac (implementation,
not split here).

**(6) kwapp: motion to photon and input to photon (power-gpu → Mac, H.264, 1920x1080).**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| 60 fps: frames delivered | | 60.0 fps | | | 60.0 |
| 60 fps: motion to photon (grab 0.6 + NVENC 4.4 + RTT/2 2.5 + decode 0.5) | 8.0 | 13.1 | 15.9 | +5.1 (64%) | 13.5 against 9.3 |
| 60 fps: input to photon (+ RTT/2 2.5 + half a frame 8.3) | 18.8 | 25.4 | 33.8 | +6.6 (35%) | 24.5 against 20.2 |
| 60 fps: drawn to encoded (on the node) | 5.0 (grab + NVENC) | 8.9 | 11.1 | +3.9 | 9.0 |
| 60 fps: encoded to arrived / to decoded | 2.5 (RTT/2) | 3.3 / 4.2 | 5.7 | +0.8 / +0.9 more | |
| 120 fps: frames delivered | | 120.1 fps | | | 120.0 |
| 120 fps: motion to photon (grab 0.6 + NVENC 4.2 + 2.5 + 0.4) | 7.6 | 13.6 | 381 | +6.0 | 12.5 against 9.1, p95 15.9 |
| 120 fps: input to photon (+ 2.5 + 4.2) | 14.3 | 19.7 | 78.7 | +5.4 (38%) | 18.8 against 15.8, p95 25.0 |
| 120 fps: drawn to encoded | 4.8 | 9.1 | 10.1 | +4.3 | 8.6 |

NVENC per 1080p frame with kwapp's settings, x11grab's frames (B):
4.2-4.4 ms median (`-benchmark_all` times a frame's send and receive
separately; summed, the first 20 frames left out). The grab alone 0.6 ms (1.6-2.8 under load).
The Mac decodes the probe's stream (0.1-0.3 Mbit/s) in 0.4-0.5 ms a frame.

Where the excess goes: the network leg is at its floor (encoded to
arrived = half the round trip + 0.8 ms of clock-offset error and send),
decoding adds 0.9 ms (0.5 of it the decoder), and 3.9-4.3 ms lie between
"drawn" and "encoded" on the node beyond the grab and NVENC. The probe
stamps the time when it starts a redraw (Python, 42 rectangles and an X
round trip, then a 1 ms sleep), so the picture grabbed is up to one
redraw period old: part or all of those ms are the probe's, not the
path's. In B at 120 fps, over 5% of frames arrived 370-460 ms late (encoded to
arrived p95 376 ms): a stall of the stream (TCP) during the
run, on a Mac at load 12-16; A had none (p95 15.9).

Verdict: at the floor within the probe's resolution in the network and
decode legs; the node's 4 ms excess is unattributed between the probe's
redraw period and x11grab's pacing. Proposal: stamp the probe's frame
after `d.sync()` and log x11grab's grab times in kwapp (or use
`-use_wallclock_as_timestamps`) to split it. Input adds 0-1.5 ms beyond its
floor terms (kwapp's stdin, XTEST, the probe's event poll at its next
redraw). The floor itself is dominated by the grab's wait (a half frame,
8.3 ms at 60 fps) and NVENC; at 120 fps input to photon is 19.7 ms, a
round trip and 15 ms.

**(7) Remote swap: page-in latency and throughput.**

| | floor | real (B) | p95 | overhead | A |
| --- | ---: | ---: | ---: | ---: | ---: |
| power-gpu: a page-in at page-cluster 0 (813 faults of 1500 touches) | 4.95 (1 RTT) | 7.51 | 10.7 | +2.6 (52%) | 7.18, p95 37.8 |
| power-gpu: sequential swap-in at page-cluster 6, MB/s | 50.1 (iperf3; 256 KiB a round trip 51) | 5.9 | | −44 (88%) | 10.3 |
| the same, readahead by cluster | 50.1 | 8.1 | | −42 (84%) | 12.8 |
| power-gpu: swap store alone, 256 KiB × 16 in flight (frames.mjs), MB/s | 50.1 | 51.4 | | 0 | 43 |
| ipseity: a page-in (813 of 1500) | 25.1 | 27.0 | 29.9 | +1.9 (8%) | 27.4 |
| ipseity: sequential swap-in, MB/s | 10.5 (256 KiB a round trip) | 3.8 | | −6.7 (64%) | 3.3 |
| the same, readahead by cluster | 10.5 | 4.2 | | −6.2 (60%) | 4.9 |
| ipseity: swap store alone, 256 KiB × 16, MB/s | 49.3 | 30.4 | | −38% | 35.7 |

The swap reads (`--node-stats`): with the kernel's default readahead (by
VMA) 61-66 KiB per request (11824 requests on power-gpu in B, 10853 on
ipseity); by cluster 113-132 KiB. Every read was BLK_READZ (packed, deflate
on the node) although these pages do not compress (735 MiB read, 731 MiB
on the wire); the writes were packed too (BLK_WRITEZ, 99% of their size).
A run (power-gpu, 15 s in, under memory pressure) logged one `page
allocation failure` in `swap_cluster_alloc_table` and went on.

Verdict: a page-in is one round trip (architectural) plus ~2 ms, the same
per-request excess as (1) and (3) (implementation, on the Mac's side). The
sequential rate is architectural in kind: the kernel's swap-in is
synchronous, one readahead window per fault, so the rate is at most the
window per round trip: 64 KiB windows give 13 MB/s at 5 ms and 2.6 MB/s at
25 ms (ipseity's 3.8 shows some overlap), far below the link, which the
swap store itself reaches (frames.mjs). On power-gpu idle each window
took about 10 ms (5.9 MB/s at 61 KiB), twice its round trip: the node's
deflate of each packed read at 800 MHz and the guest's own handling are
the candidates, not split. The window is the knob, an
implementation choice: by cluster it doubles the request size, +37% on
power-gpu and +12% on ipseity in B (+24% and +47% in A). Proposals:
readahead by cluster for node swap (the SDK writes
`/sys/kernel/mm/swap/vma_ra_enabled` at swapon, as it sets page-cluster);
a sequential prefetch in `NodeSwapDisk` (read the next 256 KiB when two
requests are consecutive, answer from it), which overlaps the next
window's round trip; and plain BLK_READ for pages that did not compress
when written (a bit per slot), saving the node's deflate per read.

**(8) kwrun through the head against direct.**

| | floor (RTT client-head + head-node + spawn) | real (B) | p95 | overhead | direct (B) | A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| power-gpu: `kwrun -n true` in the guest | 62.9 | 104 | 115 | +41.5 (66%) | 48.8 | 95.1 (direct 40.4) |
| power-gpu: the head's start of `true` from the Mac | 62.9 | 99.1 | 113 | +36.2 | 41.2 (SDK EXEC) | 73.9-85.7 |
| ipseity: `kwrun -n true` in the guest | 50.1 | 58.7 | 60.9 | +8.6 (17%) | 86.1 | 57.6 (direct 83.2) |
| ipseity: the head's start from the Mac | 50.1 | 55.0 | 57.2 | +4.9 | 78.9 | 47.8-58.0 |
| placed (`kwrun -n true`, the head chose) | | 98.9 | 108 | | | 64.5 (on ipseity) |

Through the head a program costs the client's round trip to the head,
two of the head's to the node (OPEN→OPENED, then the request to the exit)
and the spawn: to power-gpu 25 + 2 × 21 + 17 = 84 ms, plus the guest's
part. For ipseity, next to the head, the head is faster than direct (58.7
against 86.1 ms: one 25 ms round trip instead of two). In B the head
placed on power-gpu (idle), in A on ipseity.

Verdict: one head-node round trip is architectural (the head holds the
stream); the second is the same OPENED wait as in (2), implementation
(node/head/README.md, Not done: pipelining). With (2)'s fixes a program
through the head would cost 1 client-head + 1 head-node round trip + ~3
ms: about 50 ms to power-gpu from this Mac.

### Summary of the large overheads

| Path | Overhead | Kind | Bound or fix |
| --- | --- | --- | --- |
| EXEC (kwrun, the head's starts) | +1 round trip (5-25 ms) | implementation | send the request after OPEN without waiting for OPENED |
| EXEC | sandbox spawn 9-25 ms | implementation | one prepared sandbox per node, fork and drop per program (~1.5-3 ms) |
| kwrun in the guest | 3-12 ms over the SDK and a no-op host command, unsplit | implementation | instrument the host command |
| remote CPU syscall, NFS request, swap page-in, kw network request | ~1-2.5 ms per round trip over the floor | implementation, Mac side (node and wire at the floor) | per-RUN timestamps both ends; raw TCP for remote CPUs |
| sequential swap-in | 4-9x below the link | architectural (one window per round trip) | readahead by cluster (+12-47% measured), SDK prefetch, plain reads of incompressible pages |
| NFS create/unlink | 1-2 RPCs + 2.9 ms commit | architectural (NFS `sync`) | an `async` export would drop the commit (loses data on a server crash) |
| docker run from the guest | +330-390 ms | architectural (~7 sequential API round trips) + the CLI's start in kwemu (123-149 ms) | |
| head to a node far from the head | +1 head-node round trip | implementation | the same OPENED pipelining |
| guest bulk TCP (/kw, kw network) | at the link in A, a third of it in B | implementation, guest TCP stack on a loaded Mac | not split here |

### Not proven

- The per-request excess on the Mac's side (1-2.5 ms) is located by
  elimination (the node and the wire are at the floor in kernel-less
  tests), not by timestamps.
- power-gpu's clock (powersave governor) and both machines' other work
  move node-side costs by up to 2x between A and B; a quiet, fixed-clock
  run was not possible on the shared machines.
- The kwapp node excess is not separated from the probe's redraw period.
- The swap readahead and prefetch proposals and the EXEC fixes were not
  implemented; their gains are estimates from these measurements (the
  cluster readahead was measured).
- In the 11:38 boot, the guest's NFS ran at 2.5-4.3 MB/s and the SDK then
  declared power-gpu lost ("its streams connect again when it is back"),
  ending both leases (remote CPUs and swap). The SDK's node code was being
  changed by another session at that time; not reproduced in the next
  three boots, not chased.
- The guest Vulkan path (no WebGPU adapter on power-gpu after the driver
  upgrade) and guest GL were not measured.

## Volumes (volumes.mjs, shared-two.mjs, volume-chaos.mjs)

`volumes.mjs` runs the same workloads on each volume a Debian guest
mounts and on its tmpfs (the floor); `shared-two.mjs` runs two guests on
one shared volume, B making a file every second (written, then renamed),
A watching with inotifyd, timed on the host; `volume-chaos.mjs` SIGKILLs
the node's kwnode while a guest writes 128 MiB to a block volume, then
reads the file back after a reboot with no cache.

### Results (2026-12-08, from the Mac)

The raw link over ssh: power-gpu about 16 MB/s each way; ipseity to the
Mac about 3 MB/s, the Mac to ipseity about 8 MB/s.

| Mount | Write MB/s | Read MB/s | 256 random 4K ms | 1000 files: make ms | find ms | cat ms | rm ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/kw` (power-gpu, shared) | 22.9 | 12.1 | 8298 | 38012 | 1642 | 23864 | 29636 |
| power-gpu `work` (shared) | 25.5 | 7.7 | 12093 | 34351 | 1594 | 23588 | 28580 |
| power-gpu `home` (block, cached) | 24.6 | 3047 | 196 | 1205 | 18 | 32 | 345 |
| ipseity `scratch` (shared) | 10.2 | 2.9 | 21794 | 135272 | 6385 | 133362 | 90547 |
| ipseity `disk` (block, cached) | 11.8 | 2782 | 174 | 1670 | 17 | 30 | 288 |
| guest tmpfs (floor) | 609.5 | 12800 | 174 | 608 | 13 | 15 | 54 |

Block volumes without the local cache (`--no-cache`): power-gpu 18 MB/s
write, 10.2 read, random 3488 ms, cat 12208 ms; ipseity 11.8, 2.4, 11334
ms, 42781 ms. With the guest's 4 MiB readahead: power-gpu 12.1 / 16.1
MB/s, ipseity 12.7 / 2.4 MB/s.

- A block volume runs at the link for new data and near the floor for
  metadata and cached data (its file system is the guest's own).
- A shared volume pays round trips per file (NFS open, close, create,
  commit): 25-130 ms a small file from the Mac. Delegations do not
  remove them.
- shared-two (power-gpu `work`, 10 files, two runs): A told of 10 of 10,
  each read with B's content; from B's command start to A's event, median
  338 and 1572 ms, max 1335 and 2587 ms (B's own NFS round trips
  included).
- volume-chaos (power-gpu `home`): kwnode killed 3.2 s into the write;
  the write paused and finished (9.1 s in all), and the file read back
  after a reboot hashed the same.

### Not proven

- ipseity's link drops for about 15 s at times (8-12% ping loss), with
  Tailscale's path direct and its packets kept out of the mesh; not
  located.
- Whether a guest's own changes to a shared volume are ever raised twice
  (its own event and the relayed one) was not measured.
- The page's volume settings were not run in a browser, nor a block
  volume's hotplug in worker mode.
