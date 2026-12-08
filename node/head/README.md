<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwhead: the machine's control plane

kwhead is a daemon on a server that is always on. It keeps the machine's
kwnodes ([../README.md](../README.md)) and the programs they run, so a
program outlives the tab, CLI or guest that started it, and any of them can
attach to it later. It is a Node 24 program; the client is
`js/core/kwhead.ts` (the daemon imports its types and `js/core/kwnode.ts`).

```sh
node node/head/kwhead.ts --config kwhead.toml    # --check: validate and exit
node js/cli.ts --distro debian --head 'ws://HOST:7445/#token=SECRET'
```

```toml
# kwhead.toml
name = "kwhead"
listen = "100.93.67.108:7445"        # the tailnet address
token = "..."                        # at least 16 characters; clients present it in their hello
allow_origins = ["https://unkernel.example"]   # browsers' Origin ("*": any)
ring = "1M"                          # output kept per program (bytes, K, M or G)
# state = "/root/kwhead/state.json"  # the registry; default state.json next to the config

[[node]]
name = "power-gpu"
url = "ws://100.120.65.76:7443/#token=..."       # how the head reaches it
# client_url = "wss://power-gpu.<tailnet>.ts.net:7444/#token=..."   # what clients get; default url
labels = ["gpu=rtx4090", "site=lan"]   # for kwrun --label; default none

# [place]                             # the placement's weights (Placement); these are the defaults
# cpu = 100
# mem = 20
# gpu = 10
# data = 20
# rtt = 1
```

| File | What |
| --- | --- |
| `kwhead.ts` | the daemon: kwhead.toml, the nodes, the head, a clean stop at SIGINT or SIGTERM |
| `head.ts` | a head: its registry, the endpoint (origins checked), a session per connection, close() |
| `session.ts` | one client's connection: the hello and token, requests by id, stdin, limits per client |
| `requests.ts` | the requests' fields, checked |
| `nodes.ts` | one node's connection (NodeLink): kept up, a lease of no cores, PING and STATS every 5 s with deadlines, the probe program |
| `probe.ts` | the probe program and its reports (the machine's load) |
| `place.ts` | the placement: which node runs a program, and why; the cores it reserves |
| `resolve.ts` | where a node finds a command and its architecture; the lookups kept |
| `registry.ts` | the programs: their EXEC streams, attached clients, owners, restarts |
| `ring.ts` | a program's kept output |
| `store.ts` | the registry's file: atomic writes, a corrupt file kept aside |
| `exec.ts` | EXEC streams: the request, the node's messages, a short program run to its end |
| `deadline.ts` | a promise with a deadline |
| `config.ts` | kwhead.toml (a TOML subset) |
| `ws.ts` | the server side of WebSocket |
| `test/` | `node --test 'node/head/test/*.test.ts'` (Tests) |
| `../../js/core/kwhead.ts` | the client (KwHead) and the protocol's types |
| `../../js/core/kwhead-host.ts` | createKernel's `head`: the nodes, and the guest's kwrun through the head |

## What it does

- **Nodes.** The head connects to each node, takes a lease of no cores (a
  node opens streams only under a lease) and every 5 s pings it and reads
  its STATS: its round trip, when it last answered, and what is free (the
  cores and memory at the connection, the offer's free ones plus the
  leases' then, minus what leases that hold cores or memory hold now), and
  its frames in and out (STATS totals, and their rates). A node whose
  connection closes is down at once; one that does not answer three polls
  in a row (15 s: a loaded machine answers late) is down then, and its
  programs' streams end; the head connects again every 5 s, each attempt
  (the connection, the lease, the first STATS) given 15 s. A node that
  connects again may be another kwnode: what the head kept about it (its
  command lookups, the directories it made) is dropped. On a node that runs programs the head keeps a
  probe program (a shell loop as `kwuser`, like any EXEC program) that
  reports every 2 s the machine's CPUs and how many were busy
  (`/proc/stat`), its load average, total and available memory, the file
  system of `/kw`, and its GPUs' use (`nvidia-smi`, if its programs see
  the GPU).
- **Programs.** Each program the head starts gets an id that is never
  reused, and a record: its node, argv, cwd, who started it (the client's
  name and address), when, its state (`running`, `restarting` between two
  runs (Supervision), then `exited` with its status, `killed` with the
  signal, `failed` with why it did not start, or `lost`), how many clients
  are attached, its output's size, its restarts and when its current run
  started, and why the head chose its node. The
  head holds the program's EXEC stream (node/PROTOCOL.md, Remote
  execution): a program runs whether clients are attached or not.
- **Output.** stdout and stderr go to the attached clients and into a
  ring, the last 1 MiB (`ring`). An attach replays the ring (or from an
  offset the client gives, at most the output's end) and then sends the
  output as it comes. A client whose socket holds more than 8 MiB is
  detached. Ended programs keep their
  output, the newest 64 of them; 1000 programs are kept in all.
- **Detached and owned.** A program started with `detach` runs on when its
  clients go (its stdin is closed at once unless asked). One started
  without it is owned by its client: when that client's connection closes
  the head hangs it up (as kwnode does when a client goes: SIGHUP, SIGKILL
  5 s later), also when it went while its start was under way. `detach`
  (the op) only stops a client's output.
- **Persistence.** The registry is written to `state.json` (mode 600,
  100 ms after a change, and at SIGINT or SIGTERM): a temporary file
  written and fsynced, renamed over it, the directory fsynced. A file the
  head cannot read (or of another version) is kept as
  `state.json.corrupt-TIME` and the head starts with an empty registry,
  its ids going on from the file's `next` when that can be read; a program
  record it cannot read is dropped. At a start the programs
  that were running are `lost` ("kwhead restarted"): their streams ended
  with the old process, and their nodes hung them up; those with a restart
  policy start again 5 s later instead (their start requests are saved).
  Output is not saved: after a restart the records stay, their output is
  gone. A program whose node goes down is `lost` likewise.
- **Limits.** Before the hello: 10 s, and messages of at most 64 KiB;
  then 16 MiB. Per client: 64 requests in flight (`wait` aside) and 256
  `wait`s; a client's waits go with it.
- **Stopping.** At SIGINT or SIGTERM the head stops listening, saves the
  registry, closes its clients' connections (1001) and its nodes', and
  exits (within 2 s). Its programs end with their streams (their nodes
  hang them up); the supervised ones start again with the next head.

## Placement

A program started without a node (`kwrun CMD`, `start` without `node`)
runs where the head places it (`place.ts`); `kwrun --why` shows the
choice. First the nodes that cannot run it are left out:

- down, or no exec;
- without a label asked (`--label KEY=VALUE`, kwhead.toml's `labels`);
- without a GPU when one is asked (`--gpu`, and `kwapp` asks itself): for
  a program, a node whose programs see the GPU (OFFER bit 9); for
  `--place` without a command (Docker's `--gpus`), a node with any GPU;
- without the command: the head looks it up on each node (an EXEC of a
  short shell script, as execvp would: a path, else the node's `PATH`, no
  builtins) and reads the ELF header; the node must run that architecture
  (`x86_64` nodes run `x86_64` and `i386`; a script runs anywhere). A
  name's lookup is kept per node, 60 s when found and 5 s when not (1024
  at most); a path (in `/kw`) is looked up each time. A run that does not
  start (EXEC's error, or status 127 from the sandbox's exec) drops its
  node's lookup of the command.

An `aarch64` program that no node runs is the guest's own architecture:
the head answers `local` and kwrun runs it in the guest instead (as the
guest user, in its directory, with kwrun's stdio as pipes). A command no
node has is refused (`no no-such-cmd there` for each node).

The others get a score, the sum of terms (weights in `[place]`):

| Term | Value |
| --- | --- |
| `cpu` | `cpu` × (idle CPUs − the cores it wants) / CPUs, or `cpu` × (idle − wanted) / wanted when too few are idle (negative); idle: CPUs − max(busy over the last 2 s, cores leased to guests); `--cores N`, default 1 |
| `mem` | `mem` × available / total memory |
| `gpu` | without `--gpu`, −`gpu` on a node with a GPU (keep it for GPU work); with it, −`gpu` × its use |
| `data` | −`data` when the program works in `/kw` and the node reaches `/kw` over NFS; three times with `--io` |
| `rtt` | −`rtt` × the round trip in ms: the head's to the node for a program (its stdio goes through the head), the client's own for `--place` (Docker's CLI reaches the node directly) |

The best score wins. A node not measured yet gets no `cpu` and `mem`.
Leases are not taken for the program: the probe's busy CPUs include what
programs and containers there already do. A start (or a supervised
program's next run) reserves the cores it asked on the chosen node for
4 s, until the probe can show them busy: they count as busy for the
placements after it, so programs started at once spread. `kwrun --place`
reserves nothing.

## Supervision

`kwrun --restart on-failure|always CMD` (`start` with `restart`; implies
`detach`) keeps the program under the head's watch: when a run ends
(`on-failure`: unless it exited 0) the head waits (1 s, doubled after each
run shorter than 10 s, up to 60 s), places it again and starts it, the
same id, its output appended (with a `[kwhead]` line about the restart),
attached clients staying attached. A run lost with its node is placed
again once the head has checked that node (a ping): another node if it is
gone, unless `--on` pinned the program. A start that fails (no node fits)
counts as a run and backs off. `kwrun --kill ID` (and a hangup) ends the
supervision: the program is not started again. `kwrun --ps` shows each
program's node, state (`restarting in 4s (exited 7 on ipseity)`), restarts
and uptime (the current run's).

## Protocol

One WebSocket per client. The client's first message is a text one:
`{"op":"hello","version":1,"token":"…","client":"name"}`; the head answers
`{"op":"hello","version":1,"name":"kwhead"}` or `{"error":"…"}` and closes.
A browser's Origin must be in `allow_origins`. The page takes one head
(Add a machine, a head; `head=`): its `nodes` answer lists the machines
the page shows and boots with, each reached at its own URL.

Requests are JSON text messages with an `id`; the answer has the same `id`
and the result's fields, or `error`:

| op | Fields | Answer |
| --- | --- | --- |
| `nodes` | | `nodes`: KwHeadNode[] (name, the client URL with its token, up, error, arch, cores, coresFree, ramBytes, ramFree, leases, gpuVk, gpuGl, exec, execGpu, services, rttMs, seen, labels, load (the probe's), traffic) |
| `ps` | | `programs`: KwHeadProgram[] |
| `start` | `argv, env, cwd`, `node` (default: placed), `place` (KwHeadPlace: gpu, labels, io, cores), `restart`, `mkcwd`, `tty, cols, rows`, `detach`, `stdin` (default !detach), `attach` | `program`, or `local` (the path of an aarch64 program no node runs); `placement` when placed |
| `place` | `argv` (optional), `cwd, env, place` (KwHeadPlace, with `clientRtt`: the client's round trips by node) | `placement`: the node or `local`, each candidate's score and terms or why not, ms |
| `attach` | `program`, `since` (an output offset; default 0) | `program`, `from` (where the replay starts), `dropped` (bytes asked for that the ring no longer has); then the replay, then the output as it comes |
| `detach` | `program` | |
| `signal` | `program, signo` (ends its supervision) | |
| `hangup` | `program` (ends its supervision) | |
| `resize` | `program, cols, rows` | |
| `wait` | `program` | `program`, once it ended |

A program's stdio are binary messages, `u8 type, u32 program (LE),
bytes`: client to head 1 stdin, 2 stdin EOF (no bytes; an attached client,
while the program's stdin is open); head to client 1 stdout, 2 stderr.
Events are text messages without an `id`: `{"event":"exit","program":…}`
to each attached client after the program's last output (or at once,
after the replay, when attaching to one that ended), and
`{"event":"detached","program":…,"reason":"…"}` to a client the head
detached.

Anyone with the head's token gets the nodes' URLs and tokens (`nodes`):
they lease directly, the head is not in their path. Trust is the tailnet's
(the machine's owner's devices).

## The SDK and the guest

createKernel's `head` (the CLI's `--head URL`) reads the head's nodes at
the boot; those that are up are used as `nodes` ones (GPU, `/kw`, remote
CPUs and swap, all leased directly), and the guest's `kwrun` is the head's
(js/core/kwhead-host.ts), connected at its first use and again after the
connection dropped:

```sh
kwrun [-n] CMD...                  # as without a head, through it, where the head places it; Ctrl-C hangs it up
kwrun --on NODE | --gpu | --label KEY=VALUE | --io | --cores N  CMD...   # pinned, or hints
kwrun --why CMD...                 # the choice on stderr first: each node's score and terms, or why not
kwrun --detach CMD...              # prints its id; runs on without this guest
kwrun --restart on-failure|always CMD...   # detached and supervised
kwrun --place [--why] [--gpu ...] [CMD...] # the node it would use, by this guest's distance
kwrun --ps                         # the head's programs: node, state, restarts, uptime
kwrun --attach ID                  # its kept output, then live; its exit status; Ctrl-C detaches
kwrun --wait ID                    # its exit status
kwrun --kill ID [SIGNAL]           # default TERM; ends its restarts
kwrun --list                       # the nodes: up or down, free cores and memory, round trip
kwtop [-d SECONDS] [-n FRAMES]     # (kwrun --top) the nodes and running programs, live
```

`kwtop` redraws every 2 s: per node its CPUs busy of all, load average,
free memory, GPU use and memory, `/kw`'s file system, the leases that hold
cores or memory, the head's round trip, and the node's frames in and out
since it started and per second (STATS); then the programs that run or
wait to restart, with their node, restarts, uptime and output.

```
kwhead kwhead, 2026-12-07 03:03:42 UTC: 2/2 nodes up, 2 programs running (56 ended kept)
NODE       STATE  CPUS BUSY  LOAD   MEM FREE           GPU  /kw   LEASES  RTT     TRAFFIC IN/OUT     RATE IN/OUT
power-gpu  up     17.1/20    17.39  22.7 GiB/31.1 GiB  -    ext4  0       22 ms   206.7 KiB/3.9 MiB  80 B/s / 504 B/s
ipseity    up     4.1/8      6.85   38.0 GiB/62.6 GiB  -    nfs4  0       0.4 ms  2.2 KiB/13.2 KiB   55 B/s / 489 B/s

ID  NODE     STATE                                   RESTARTS  UPTIME  OUTPUT  COMMAND
57  ipseity  running                                 3         27s     360 B   sh -c echo on $(hostname) at $(date +%T); exec sle
58  ipseity  restarting in 2s (exited 7 on ipseity)  2         -       237 B   sh -c echo try on $(hostname); sleep 1; exit 7
```

## Docker

The guest keeps one Docker context per node (../README.md, Docker); the
head does not proxy Docker's API. `kwrun --place` picks the context by the
same placement, with the guest's own round trips:

```sh
docker --context "$(kwrun --place --gpu)" run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
docker context use "$(kwrun --place)"
```

A `kw` context placing each container would be a Docker API proxy: it
would have to follow the CLI's create, then on 404 pull and create again
on the same node, the hijacked attach and exec streams, logs and wait on
the container's node, and list calls merged from every node, all over a
new stream from the guest to the head. Not done: per-node contexts are
exact, and a container's node is in its context.

## Deployment (ipseity)

```sh
# /root/kwhead: kwhead.toml (mode 600), state.json, kwhead.log; app/ holds
# node/head/*.ts, js/core/kwnode.ts, js/core/kwhead.ts and {"type":"module"}
tmux new-session -d -s kwhead "cd /root/kwhead && node app/node/head/kwhead.ts \
  --config /root/kwhead/kwhead.toml 2>&1 | tee -a /root/kwhead/kwhead.log"
tailscale serve --bg --tls-terminated-tcp=7446 tcp://100.93.67.108:7445   # wss://ipseity.<tailnet>.ts.net:7446
```

`/root/kwhead/url.txt` has the `ws://` URL with its token, `url-wss.txt`
the `wss://` one (for pages served over https).

## Measurements

2026-12-07: the Mac 23 ms from ipseity (the head) and 5-8 ms from
power-gpu; ipseity 21 ms from power-gpu. Medians.

| | through the head | direct |
| --- | ---: | ---: |
| `kwrun -n true` in the guest, on power-gpu | 82-87 ms | 23-26 ms |
| `kwrun -n true` in the guest, on ipseity | 62-65 ms | 77-81 ms |
| `true` from the Mac (KwHead / KwNode), on power-gpu | 76 ms | 23 ms |
| `true` from the Mac, on ipseity | 65 ms | 77 ms |

Through the head a program costs the client's round trip to the head plus
two of the head's to the node (OPEN, then the request to the exit), so a
node near the client and far from the head pays the most; a node next to
the head gets cheaper than direct (one round trip to the head instead of
two to the node; ipseity starts a program in about 30 ms). Attach: the answer 26 ms after the request from the Mac (one round
trip), the first kept line in the guest 30 ms after `kwrun --attach`, then
the live output as it comes; replaying a full 1 MiB ring 184 ms. Connect
and hello: 90 ms over `ws://`, 130 ms over `wss://`.

Checked by hand (2026-12-07): a guest started `kwrun --detach sh -c 'for i
in $(seq 60); do date; sleep 1; done'` and powered off; a new guest's
`kwrun --ps` showed it running, `kwrun --attach` replayed the 16 lines kept
then the rest live and exited 0, as did `--wait`. A head restart left a
running program `lost` ("kwhead restarted"; its node had killed it) and the
ended ones as they were. `--kill` (TERM: killed 15), hangup (killed 1,
47 ms), an owner's connection closing (killed 1), 3 MB of output (1 MiB
replayed, 1951424 bytes reported dropped).

Placement and supervision, 2026-12-07 (the head on ipseity; ipseity 4-8
of 8 CPUs busy with other work):

- `kwrun -n true` in the guest on the Mac: placed 53-62 ms, `--on
  ipseity` 53-68 ms, `--on power-gpu` 99-116 ms (placement chose ipseity;
  a name's lookup is kept, so placing costs nothing then). A first lookup
  takes one EXEC per node: 74 ms for `gzip`, 190-290 ms for a path in
  `/kw`. `kwrun --place` 28 ms.
- A CPU job went to power-gpu (score 56.9 against 10.0: ipseity 5.6 of 8
  CPUs busy, `/kw` over NFS); with 20 busy loops on power-gpu (19.8 of 20
  busy) 6 s later, to ipseity (37.5 against −99.3).
- `--gpu nvidia-smi` went to the only node whose programs see the GPU (a
  second kwnode on power-gpu, OFFER bit 9; the deployed one did not offer
  it then); `--place --gpu` to power-gpu; an aarch64 `uname` copied into
  `/kw` ran in the guest (`aarch64`, status 0).
- A `--restart always` program SIGKILLed on ipseity ran again there
  1.0 s later; with ipseity's kwnode stopped it was lost at 03:02:56.694
  and running on power-gpu at 03:02:57.717; after a head restart it ran
  again 5 s after the start. `on-failure` with `exit 7`: runs 1, 2 and 4 s
  apart until `kwrun --kill`.

## Tests

```sh
node --test 'node/head/test/*.test.ts'    # Node 24; about 3 s
```

| File | What |
| --- | --- |
| `units.test.ts` | the ring, the registry file (atomic, corrupt), the probe's reports, the lookups, kwhead.toml |
| `place.test.ts` | the placement's constraints, scores, kept lookups and reservations, over stand-in nodes that run the lookups on this machine |
| `registry.test.ts` | output and attach (replay, offsets, overflow), slow clients, owners, waits, supervision and its backoff, a lost node, persistence across a restart |
| `head.test.ts` | a head on loopback through the SDK's client: the hello's refusals (token, version, origin, a large first message), stdio, attach, limits per client, a restart of the head |
| `nodes.test.ts` | NodeLink against a stand-in kwnode (`fake-kwnode.ts`): STATS and the probe, a closed connection, a hung node, a lease never answered |
| `kwnode.test.ts` | a head over two real kwnodes with exec (a kwnode build in `KW_ZIG_OUT`, root, bubblewrap, kwuser, `/kw`; skipped otherwise): a node killed under a supervised program, a node stopped |

`fake-node.ts` is the stand-in node: its EXEC streams are driven by the
test, or run the program on this machine.

## Not done

- Leases still go to the nodes directly; the head does not lease on a
  client's behalf. A reservation is cores only, and timed, not held for
  the program's life.
- A supervised program that keeps failing is started again every 60 s
  for ever (no limit on attempts).
- A Docker API proxy that places containers (Docker, above).
- Output is not saved across a head restart; a program does not survive
  one (kwnode has no reconnect window, `grace`).
- The head starts a program with OPEN and then its request: two round
  trips to the node, where pipelining them would save one.
- One head; no replication.
