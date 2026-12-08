<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwnode protocol, version 1

Between an unkernel guest's host (the SDK, `js/core/kwnode*.ts`, or the
test harness, `src/emu/harness_remote.zig`) and a kwnode (`node/src`).
`node/src/proto.zig` is the reference.

## Transport

One TCP connection per client: either a WebSocket (browsers and the SDK;
one binary message per frame) or raw (the harness: the 4 bytes `KWN1`,
then each frame as `u32 length, frame`). kwnode tells them apart by the
first bytes (`GET ` or `KWN1`). A browser's WebSocket is refused unless its
`Origin` is in `allow_origins`; Node's sends none. The node joins a
message's fragments and answers WebSocket pings. Frames are at most
8 MiB. Every integer is little-endian. A client that has not sent its
HELLO 10 s after it connected is disconnected; a node takes at most 1024
connections at once (it closes more at once).

Each frame starts with a header: `u8 type, u8 0, u16 channel`. Channel 0
is the control channel; channels 0 to 31 are cores (RUN, EVENT, INTERRUPT);
channels from 0x100 are GPU streams. Strings are `u16 length, bytes`.

`KWNODE_NET="rtt=40ms,jitter=5ms,bw=50mbit"` on either side delays what
that side sends by half the round trip (plus jitter) and by its size over
the bandwidth: tests on loopback see an internet link's costs. As on a
link, frames sent back to back are in flight together, in order, and the
sender is not held while they are.

## Handshake and lease

| Type | Name | Direction | Body |
| --- | --- | --- | --- |
| 0x01 | HELLO | client | `u16 version, str token, str client` |
| 0x02 | OFFER | node | `u16 version, u16 cores, u32 flags, u64 ram, str name, str arch` (the cores and ram no lease holds) |
| 0x03 | LEASE | client | `u16 cores, u64 ram` (0 cores: the GPU alone; 0 ram with cores: all that is free) |
| 0x04 | LEASED | node | `u32 id, u16 cores, u64 ram, u64 key, u64 swap` |
| 0x08 | JOIN | client | `u32 id, u64 key, u16 core` (0xffff: no core, the swap disk's connection) |
| 0x09 | JOINED | node | `u16 core` |
| 0x05 | ERROR | node | `u16 code, str message` |
| 0x06 / 0x07 | PING / PONG | both | any bytes, echoed |
| 0x40 | STATS | client | none (Statistics, below) |
| 0x41 | STATS_REPLY | node | `u32 length, JSON` (UTF-8) |

OFFER flags: bit 0 Vulkan renderer, bit 1 vtest (GL) renderer, bit 2 the
native kwemu executor, bit 3 the Wasmtime executor, bit 4 nvidia-smi, bit 5
encoded Vulkan frames, bit 6 packed swap I/O (BLK_READZ, BLK_WRITEZ), bit 7
SERVICE streams (the names are not in the offer: a client opens one and
sees), bit 8 EXEC streams, bit 9 EXEC programs see the GPU (README.md,
Native GPU apps), bit 10 volumes (Volumes, below), bit 11 the
Hypervisor.framework executor (the CPU itself; README.md, Executors), bit
12 DISPLAY streams (macOS apps and simulators: DISPLAY.md). ERROR codes: 1 version,
2 token, 3 busy (other leases hold what was asked, or too many leases), 4 more than the node has, 5 protocol,
6 no lease (or no such core), 7 unavailable.

A node holds several leases at once (one per guest), within its `cores` and
`ram` in total; OFFER tells what is free at the hello. The connection that leased holds its lease, and
other connections join it as one core each (JOIN with the lease's id and
key): one connection per remote CPU, so each CPU's thread has its own (and one
without a core for the swap disk, in the kernel's worker). The lease ends
when the connection that sent LEASE closes, whatever the others do: the
node frees its cores, memory and swap store at once and closes the
connections that joined it (a browser closes a busy worker's sockets only
when it kills the worker, 2 s after a reload, when the reloaded page has
leased again). JOIN on an ended lease is refused. Each core of a lease runs on one
connection: the one that joined as that core, or the one that leased from
its first RUN on it; a JOIN as a core that runs elsewhere, and a RUN on a
core another connection runs, are refused with ERROR 6. Sockets get TCP keepalive
(10 s idle, 5 s interval, 3 probes; 25 s send timeout): a client that
vanishes without closing loses its session in about 25 s. Of the leased
memory, 256 MiB per core counts as the cores' page caches and the rest
(`swap` in LEASED) is the swap store; a core's page copies may grow to its
share of the whole lease (committed as they are used).

## Cores: RUN and EVENT

The client keeps every page; the node keeps copies (node/src/exec.zig).

**RUN** (client, channel = core):
`u64 pgd, u64 quantum_ns, u32 flags, regs[800], u32 n_inval, u32 n_pages`,
then `n_inval` ranges `u64 start, u64 end` the node drops, then `n_pages`
pages `u64 va, u8 perm, page` it installs (replacing its copy).

- `pgd` names the address space (the node keeps one set of pages per pgd).
- `quantum_ns`: after this long the node returns KW_EV_BUDGET (0: never),
  the kernel's tick on that CPU.
- flags bit 0: drop every page of this address space first. Bit 1 (lazy):
  at KW_EV_BUDGET keep the written pages here; they come with the next
  other event or a SYNC.
- `regs` is `struct kw_regs` (include/kw_emu.h).
- perm: bit 0 R, 1 W, 2 X. A writable page is writable on the node; the
  node tracks its writes itself (the first one faults locally).

**EVENT** (node): `u32 kind, u32 access, u64 addr, u64 insn, u64 icount,
regs[800], u32 n_dirty`, then `n_dirty` pages `u64 va, page`: every page
written since the last EVENT, as XOR against the copy the client has.
`kind` and the fields are kw_run's (`enum kw_event_kind`), `icount` the
instructions retired by this RUN. KW_EV_FAULT means the node lacks the
page or may not access it: the client's kernel handles the fault, and the
next RUN carries the page. Written pages that do not fit the EVENT come
first in **DIRTY** frames (0x13, same channel: `u32 n, pages`, about
4 MiB each).

**INTERRUPT** (0x12, client, channel = core, no body): end the core's RUN
now (KW_EV_INTERRUPT). One that arrives between runs is dropped: the client
checks its CPU's pending interrupts before each RUN.

**SYNC** (0x14, client, channel = core, between runs): the pages written
since the last write-back (lazy RUNs), as DIRTY frames and a **SYNCED**
(0x15: `u32 n, pages`).

One RUN at a time per core, on that core's executor thread, so INTERRUPT
is read meanwhile.

## Pages

A page is `u8 encoding` and its data:

| Encoding | Data |
| --- | --- |
| 0 zero | none: all zeros |
| 1 raw | 4096 bytes |
| 2 runs | `u16 zeros, u16 n, n bytes` repeated until the page is covered |
| 3 XOR runs | the same runs over (new XOR the receiver's copy) |

A page whose runs would be longer than 4096 bytes goes raw.

## Swap store

On any connection of the lease, channel 0, answered in order:

| Type | Name | Body |
| --- | --- | --- |
| 0x30 | BLK_READ | `u32 id, u64 offset, u32 length` |
| 0x31 | BLK_DATA | `u32 id, i32 status, bytes` |
| 0x32 | BLK_WRITE | `u32 id, u64 offset, u32 length, bytes` |
| 0x34 | BLK_DISCARD | `u32 id, u64 offset, u32 length` |
| 0x33 | BLK_DONE | `u32 id, i32 status` (0, or -errno) |
| 0x35 | BLK_READZ | `u32 id, u64 offset, u32 length` (answered by BLK_DATAZ) |
| 0x36 | BLK_DATAZ | `u32 id, i32 status, packed` |
| 0x37 | BLK_WRITEZ | `u32 id, u64 offset, u32 length, packed` (answered by BLK_DONE) |

With OFFER bit 6 a client may send page-aligned reads and writes packed:
`packed` is a bitmap of the non-zero pages of the range (bit i of byte i/8
is page i), a codec byte (0 stored, 1 deflate-raw, RFC 1951), then those
pages in order, stored or as one deflate-raw stream. A zero page costs one
bit; a sender stores pages that deflate does not shrink.

Pages never written read as zeros. A read, or a packed write, longer than
a frame holds fails with -EINVAL; a range outside the store with -EIO. The store lives in the
node's memory: it ends with the lease.

## Volumes

With OFFER bit 10 the node has volumes (README.md, Volumes): storage that
guests mount. A **shared** volume is a directory of the node that its NFS
server exports: a guest mounts `export` through the node's `nfs` service
and sees the other guests' changes (and, on a WATCH stream, is told of
them). A **block** volume is a disk image (ext4) that one guest at a time
claims and reads and writes as a disk.

| Type | Name | Direction | Body |
| --- | --- | --- | --- |
| 0x50 | VOLUMES | client | none |
| 0x51 | VOLUME_LIST | node | `u16 n`, then per volume `str name, u8 mode` (0 shared, 1 block)`, u64 size, u64 used, str path, str export, str holder` |
| 0x52 | CLAIM | client | `str name, u64 client, u64 key, str holder` |
| 0x53 | CLAIMED | node | `u16 handle, u64 key, u64 size, u64 image, u64 generation` |
| 0x54 | VREAD | client | `u32 id, u16 handle, u64 offset, u32 length, u8 flags` (bit 0: the node may deflate) |
| 0x55 | VDATA | node | `u32 id, i32 status, packed` |
| 0x56 | VWRITE | client | `u32 id, u16 handle, u64 offset, u32 length, packed` |
| 0x57 | VDONE | node | `u32 id, i32 status` (0, or -errno) |
| 0x58 | VFLUSH | client | `u32 id, u16 handle` (answered by VDONE once the image is on stable storage) |
| 0x59 | VDISCARD | client | `u32 id, u16 handle, u64 offset, u64 length` (answered by VDONE) |
| 0x5a | RELEASE | client | `u16 handle` (no answer) |

- VOLUME_LIST: `size` is a block volume's (a shared one's is its file
  system's), `used` what it holds on the node, `path` where the node's
  configuration mounts it in a guest (empty: `/mnt/NODE/NAME`), `export`
  a shared volume's NFS path (empty for block volumes), `holder` who
  holds a block volume now (CLAIM's `holder`; empty when free).
- CLAIM takes a block volume for this connection and any other of the
  same client that presents the key. `client` is the claimant's stable id
  (its local cache's), `key` 0 for a new claim or the key of one this
  client holds (a reconnection). A claim lasts while a connection that
  made or resumed it is open, and 60 s after the last closes; meanwhile
  a CLAIM with another key is refused (ERROR 3, the message names the
  holder). The node keeps claims across its own restarts (60 s from its
  start). `image` identifies the image file (a new one, made again,
  has another), `generation` grows whenever a client other than the last
  one that claimed it claims it: a client's cache of the image is valid
  while both are those it cached under.
- VREAD, VWRITE, VFLUSH and VDISCARD may be sent many at once on any
  connection that claimed the volume; the node answers each when it is
  done, in any order, matched by `id`. Offsets and lengths are multiples
  of 4096; a read or write is at most 4 MiB. `packed` is the swap store's
  packed format (above): the non-zero pages' bitmap, a codec byte, those
  pages stored or deflated. A read past the end, or an I/O error, answers
  a negative errno.
- RELEASE gives a claim up at once (its key no longer resumes it).

A WATCH stream (OPEN kind 7, `str volume`, a shared volume) carries the
node's changes to that volume's files, node to client, as DATA of
records `u8 kind, u16 length, path`: `C` created, `D` deleted (`path` the
directory and the name), `M` written, `A` attributes changed; `path` is
relative to the volume, `/`-separated. Changes are gathered for 20 ms and
each path is told once per batch, whoever made the change (the guest's
own included: it ignores what it knew).

## GPU streams

| Type | Name | Body |
| --- | --- | --- |
| 0x20 | OPEN | `u8 kind` (1 Vulkan, 2 vtest, 3 nvidia-smi, 4 frames, 5 EXEC, 6 SERVICE: then `str name`, 7 WATCH: then `str volume`, 8 DISPLAY: macOS apps and simulators, DISPLAY.md), on a new channel from 0x100 |
| 0x21 | OPENED | none |
| 0x22 | DATA | bytes |
| 0x23 | CLOSE | none: no more data in this direction (a half-close) |

OPEN on a channel whose stream is still open is refused (ERROR 5); a
connection has at most 1024 streams open (ERROR 7 beyond).

The node connects each stream to its renderer (`gpu_vk`, `gpu_gl`, for
nvidia-smi `gpu_smi` (node/smi-relay.mjs documents its framing), or for
frames `gpu_frames` (test/vk/relay.mjs --frames-port documents its framing:
the Vulkan renderer's external presents, encoded, which a page compositor
decodes instead of the guest reading pixels back):
`tcp:HOST:PORT` or `unix:PATH`) and
passes bytes both ways: the guest's ICD speaks vk/PROTOCOL.md and its vtest
bridge the stream dialect of gl/bridge/README.md, unaware that the
renderer is remote. Streams need a lease. A renderer or service that does
not accept within 10 s is refused (ERROR 7). What the client sends and the
renderer has not read yet waits on the node: one that leaves 64 MiB unread
loses its stream (CLOSE; the connection goes on).

## Services

A SERVICE stream (OPEN kind 6, `str name`) is relayed as a GPU stream is,
to the local service the node's `services` names (`name=tcp:HOST:PORT` or
`name=unix:PATH`), or for `name:PORT` to PORT of a range
(`name=tcp:HOST:LO-HI`, LO <= PORT <= HI, PORT in decimal), or for
`name:IP:PORT` to PORT of IP in a network's range
(`name=tcp:A.B.C.D/LEN:LO-HI`, IP a dotted IPv4 address in the
network). A name the node does not list, or a service that does not
accept, is refused with ERROR 7. The guest's NFS client reaches the
shared tree this way (`nfs`, README.md, The shared tree), its Docker CLI
the node's Docker (`docker`, `port:PORT`; README.md, Docker), and its
TCP the nodes' containers (`net:IP:PORT`; README.md, Network).

## Remote execution

An EXEC stream (OPEN kind 5, with `exec = true`; else ERROR 7) runs one
program of the node's machine. Its DATA carry, client to node, first
`u32 length` and a JSON request. The node takes an EXEC's DATA right behind
its OPEN (the program exists before OPENED; DATA of a refused OPEN are
dropped), so a client sends the request with the OPEN, one round trip in
all:

```json
{"argv": ["make", "-j8"], "env": {"PATH": "/usr/bin:/bin"}, "cwd": "/kw/home/user",
 "tty": false, "cols": 80, "rows": 24}
```

then messages `u8 type, u32 length, payload`, in either direction, cut
anywhere across DATA frames:

| Type | Client to node | Node to client |
| --- | --- | --- |
| 1 | stdin bytes | stdout bytes |
| 2 | stdin EOF (none) | stderr bytes |
| 3 | a signal: `u8 signo` | exit: `u8 how` (0 exited, 1 killed by a signal), `u8 code or signo` |
| 4 | resize: `u16 cols, u16 rows` | error: UTF-8 text |

- `argv[0]` is looked up in the request's `PATH`. `env` is the program's
  whole environment (and `PWD`); the sandbox's tools, which run as root,
  see none of it. `cwd` outside `/kw` (or with `..`) is `/kw` (a macOS
  node maps it onto its shared volumes' directories: README.md, macOS
  nodes); `tty`, `cols`, `rows` are optional (false, 80, 24).
- With `tty` the program has a pty as its controlling terminal (shown as
  `/dev/console` on Linux): stdout carries its output, stderr nothing,
  stdin EOF is the EOF character (^D), and ^C in stdin is SIGINT as on any
  terminal.
- A signal goes to the program's process group. A program killed by a
  signal reports `1, signo` (also when a shell inside reports it as
  exit status 128+N).
- The exit message comes after all the output; then CLOSE. An error
  (a bad request, a program that cannot start, more than 64 MiB of client
  data the program has not read) comes instead of an exit, then CLOSE.
- The client's CLOSE, or the end of its connection, hangs the program up:
  SIGHUP to its process group, SIGKILL 5 s later.

The program runs as the node's README.md, Remote execution, describes.

## Statistics

STATS (channel 0, after the hello, with or without a lease) is answered
by STATS_REPLY, whose JSON tells what the machine has now, what the node
moved since it started and what each lease (until it ends) moved and its
cores did:

```json
{"uptime_ms": 0,
 "machine": {"cpus": 8, "mem_total": 0, "mem_available": 0, "cpu_busy": 0, "cpu_total": 0},
 "total": {"RUN": {"in": 0, "in_bytes": 0, "out": 0, "out_bytes": 0}},
 "leases": [{"id": 1, "cores": 1, "ram": 0, "sessions": 2,
   "types": {"RUN": {"in": 0, "in_bytes": 0, "out": 0, "out_bytes": 0}},
   "cores_stats": [{"core": 0, "runs": 0, "exec_ns": 0, "pages_in": 0,
     "dirty_out": 0, "dirty_bytes": 0,
     "events": {"syscall": 0, "fault": 0, "tick": 0, "interrupt": 0, "other": 0}}]}]}
```

- `total` and `types` map each frame type seen (by its name above;
  `0xNN` for a type the node does not know) to the frames the node
  received (`in`) and sent (`out`) and their bytes, the 4-byte header
  included, the transport's framing not. `total` counts every connection;
  a lease's `types` count every frame of the connections that held it,
  from their hello on.
- `cores_stats` lists the lease's cores that ran: RUNs, nanoseconds in
  the RUN loop, pages installed from RUNs, written pages sent back and
  their encoded size (address and encoding included), and EVENTs by kind
  (`tick` is KW_EV_BUDGET; `other` illegal, breakpoint and misaligned).
- `machine`: its CPUs and memory as the node sees them at start (within
  its cgroup's limits; README.md, macOS nodes for a Mac's), and the CPUs'
  cumulative ticks since boot, busy and in all (no `cpu_busy` where they
  are unknown): the use between two STATS is the change of one over the
  other's.
- What a connection moves after it left its lease (the answer to a RUN
  cut short when it closes) counts in `total` only.
