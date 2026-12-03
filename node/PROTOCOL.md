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
`Origin` is in `allow_origins`; Node's sends none. Frames are at most
8 MiB. Every integer is little-endian.

Each frame starts with a header: `u8 type, u8 0, u16 channel`. Channel 0
is the control channel; channels 0 to 31 are cores (RUN, EVENT, INTERRUPT);
channels from 0x100 are GPU streams. Strings are `u16 length, bytes`.

`KWNODE_NET="rtt=40ms,jitter=5ms,bw=50mbit"` on either side delays what
that side sends by half the round trip (plus jitter) and by its size over
the bandwidth: tests on loopback see an internet link's costs.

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

OFFER flags: bit 0 Vulkan renderer, bit 1 vtest (GL) renderer, bit 2 the
native kwemu executor, bit 3 the Wasmtime executor, bit 4 nvidia-smi. ERROR codes: 1 version,
2 token, 3 busy (other leases hold what was asked, or too many leases), 4 more than the node has, 5 protocol,
6 no lease (or no such core), 7 unavailable.

A node holds several leases at once (one per guest), within its `cores` and
`ram` in total; OFFER tells what is free at the hello. The connection that leased holds its lease, and
other connections join it as one core each (JOIN with the lease's id and
key): one connection per remote CPU, so each CPU's thread has its own (and one
without a core for the swap disk, in the kernel's worker). The lease ends
when the last of them closes. Of the leased memory, each core
gets 256 MiB of page cache; the rest (`swap` in LEASED) is the swap store.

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

Pages never written read as zeros. The store lives in the node's memory:
it ends with the lease.

## GPU streams

| Type | Name | Body |
| --- | --- | --- |
| 0x20 | OPEN | `u8 kind` (1 Vulkan, 2 vtest, 3 nvidia-smi), on a new channel from 0x100 |
| 0x21 | OPENED | none |
| 0x22 | DATA | bytes |
| 0x23 | CLOSE | none: no more data in this direction (a half-close) |

The node connects each stream to its renderer (`gpu_vk`, `gpu_gl`, or
for nvidia-smi `gpu_smi`, node/smi-relay.mjs, which documents its framing:
`tcp:HOST:PORT` or `unix:PATH`) and
passes bytes both ways: the guest's ICD speaks vk/PROTOCOL.md and its vtest
bridge the stream dialect of gl/bridge/README.md, unaware that the
renderer is remote. Streams need a lease.
