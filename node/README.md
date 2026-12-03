<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwnode: rent a machine's cores, memory and GPU to a guest

kwnode runs on another machine and gives an unkernel guest that machine's
cores (as more CPUs), memory (as swap) and GPU (as the guest's Vulkan and
GL renderer). The wire protocol is [PROTOCOL.md](PROTOCOL.md).

```sh
zig build                                  # zig-out/bin/kwnode
zig-out/bin/kwnode --config kwnode.toml    # --check: validate and exit
node js/cli.ts --cpus 2 --node 'ws://HOST:7443/#token=SECRET'   # --node-cores N
```

```toml
# kwnode.toml
cores = 4                  # 1-32, at most this machine's (and its cgroup's)
ram   = "16G"              # page caches (256 MiB per core), the rest as swap
gpu   = true               # serve gpu_vk (and gpu_gl) to guests
gpu_vk = "tcp:127.0.0.1:10210"        # node test/vk/relay.mjs --gpu
gpu_gl = "unix:/run/kwnode/gl.sock"   # test/gl/stream-relay.js; empty: no GL
gpu_smi = "tcp:127.0.0.1:10212"       # node smi-relay.mjs: the guest's nvidia-smi, read-only; empty: none
listen = "0.0.0.0:7443"
token  = "change-me"       # required; clients present it in their hello
allow_origins = ["https://unkernel.example"]   # browsers' Origin ("*": any)
name = "kwnode"
```

kwnode refuses a config that asks for more cores or memory than the machine
gives (its CPUs and memory, within its cgroup's `cpu.max` and `memory.max`
in a container), or has no token. It serves WebSocket (`ws://`; put TLS in
front, e.g. a tunnel or a reverse proxy, for a page served over https) and
raw TCP on the same port. Several guests lease it at once, each part of its
cores and memory (the SDK leases a core count's share of the free memory);
a guest uses several nodes, their cores one CPU range after another.

| File | What |
| --- | --- |
| `src/main.zig` | the daemon: config, the machine's limits, the listener, sessions, the lease and its joins, each core's executor thread, GPU relays, the swap store's messages |
| `src/config.zig` | kwnode.toml (a flat TOML subset) |
| `src/proto.zig` | frames, page encodings, the transport and KWNODE_NET |
| `src/exec.zig` | a remote core: kwemu (the native library) on shadow page tables, write tracking, lazy write-back |
| `src/swap.zig` | the swap store |
| `src/wasmtime_host.zig` | `kwemu-wasmtime`: kwemu's wasm build with its JIT on Wasmtime (`-Dwasmtime=DIR`) |
| `bench/executors.mjs` | the executors compared on the kwemu benchmark guests |
| `bench/remote.sh` | a node's CPU (and with `--swap` its swap) against local ones in a booted guest, and a pipeline's output checked |

The SDK side: `js/core/kwnode.ts` (the client), `kwnode-host.ts` (the
lease, the GPU ports, the swap disk), `kwnode-cpu.ts` (a remote CPU,
`wasm_remote_run`), createKernel's `nodes`, `nodeCores`, `nodeSwap`, and the
CLI's `--node`, `--node-cores`. The kernel side: `KW_REMOTE_CPUS` in
arch/wasm (kernel/patches/linux).

Tests: `zig build kwnode-test` (unit tests, then `test/kwnode.test.ts`: the
config checks, handshake, lease, GPU streams, simulated delay, and the
harness's guests on a remote core against local runs). The kernel paths
were checked by hand (Measurements, below).

## Remote cores

A remote CPU is a CPU of the SMP kernel whose user code runs on a node
core. The kernel runs on it here as on any CPU; where `user_mode_loop()`
would call `kw_run()` it calls the host (`wasm_remote_run()`, JSPI), which
does a RUN/EVENT round trip on that CPU's own connection. They come after
the local CPUs and boot isolated (`isolcpus=`): `taskset -c N` puts work
there. Inline and worker mode (the CLI with `--cpus 2` or more) both work.

- The kernel keeps every page; the node keeps copies on shadow page tables,
  per address space. A page it lacks is a KW_EV_FAULT: the kernel handles
  it and the next RUN carries the page and the ones after it. After a
  write fault in private anonymous memory the kernel faults in the pages
  after it too (16, doubling to 256 on sequential faults, none under memory
  pressure), so fresh memory costs a round trip per window, not per page.
- What the node must see comes from the kernel's log (`struct
  kw_remote_log`, asm/kwcpu.h), which the host reads before each RUN: TLB
  flushes on that CPU, user pages the kernel wrote, switches of mm (by a
  generation that is never reused, unlike a page table's address), and
  whether the mm ran on another CPU since. The log is in order: what the
  kernel logged before a switch belongs to the mm it switched from, whose
  pages the host checks when that mm runs here again. Pages written through ptrace or
  /proc/PID/mem, on any CPU, come from a shared ring. Only on overflow, or
  when the mm ran elsewhere in between, does the host compare every page.
- Writes are tracked on the node (the first write to a page faults there
  only) and come back as XOR against the copy sent. At ticks they stay on
  the node (lazy write-back); any other event brings them, and before the
  kernel flushes, touches user memory or leaves the mm it calls
  `wasm_remote_sync()`. They land in the frames they came from, before the
  CPU answers a flush (the frames are freed only after that).
- A writable page goes writable only if its PTE is dirty, so dirty tracking
  stays the kernel's; A is set only on pages sent, so reclaim can age them.
- ptrace single-step and the profiler run on the local kwemu.
- One executor thread per core (a thread per RUN cost more than a syscall).

Limits:

- A process whose threads run on a remote CPU and on another CPU at once
  (it pins them there itself; a CPU that only keeps the mm loaded while
  idle does not count, `kw_mm_shared()`) runs in a coherent mode: copies checked at
  every run, writes home at least every 2 ms. Message passing and futexes
  work; atomic operations and locks across those CPUs are not reliable
  (lost updates; two remote cores sharing memory also livelocked once in
  two runs). The host logs this once. Real coherence needs page ownership
  that moves between the machines: research.
- Writes into user memory through get_user_pages (O_DIRECT reads,
  process_vm_writev) are not in the log.
- The node's executor is the native kwemu, without a JIT (Executors).
- No snapshots with remote CPUs, no CPU hotplug (a reboot attaches and
  detaches nodes), no grace window (a lost node gives its tasks SIGILL).

## Remote memory

The lease's memory beyond the cores' page caches is a swap store on the
node: the SDK attaches each node's as one of the last disks (`NodeSwapDisk`; in worker mode
the worker joins the lease for it) and turns it on with `mkswap` and
`swapon`, with `vm.page-cluster` 6 (64-page readahead: swap over a link is
bound by round trips, not bandwidth). `free` shows it as swap, not RAM: memory that the kernel
addresses directly has to be in the wasm memory. Its pages live in the
node's memory only and end with the lease.

## Remote GPU

With `gpu = true` the node relays the guest's Vulkan (vsock port 1018) and
virgl (1019) streams to its renderers byte for byte: VkRenderer on WebGPU
in headless Chromium (`test/vk/relay.mjs --gpu` uses the machine's own
Vulkan device instead of SwiftShader), and the native `virgl_test_server`
behind `test/gl/stream-relay.js` and vtest-bridge's helper. On a container
with an NVIDIA driver, Vulkan needs GLVND's `libEGL.so.1` (the driver loads
it), and Chromium needs `--disable-vulkan-surface` (relay.mjs passes it).
Frames come back as the renderers send them (readback); encoding them on
the node is not done.

## Measurements (2026-12-03)

Container, i7-12700K (20 threads), 24 GiB, RTX 4090, loopback.

Remote CPU against local CPU, the SMP kernel booted with `--cpus 2` and a
2-core node, the same guests pinned with taskset, outputs identical:

| | local CPU (JIT) | remote CPU | remote, 40 ms round trip |
| --- | ---: | ---: | ---: |
| kbench mem | 0.07 s | 0.21 s | 2.73 s |
| sieve+fib | 0.06 s | 0.14 s | 1.26 s |
| kbench sha | 0.06 s | 0.22 s | 1.31 s |
| kbench fp | 0.17 s | 0.50 s | 1.59 s |
| kbench interp | 0.08 s | 0.27 s | 1.04 s |
| a syscall | 0.2 us | 36 us | 41.6 ms |
| shell work (fork, exec, pipes) | 1.65 s | 2.97 s | 9 min 47 s |

(The 40 ms column is from a build before the last fixes, slower by about
1.5x on loopback.) The remote CPU runs the native kwemu at its speed; the
local CPU has V8's JIT. Over a long link compute-bound work pays the first
faults (a few dozen round trips per program) and syscall-heavy work pays a
round trip per syscall.

Over a real link (2026-12-03, a Mac M-series guest host, power-gpu's node
5.4-6.7 ms away over Tailscale on a LAN, `bench/remote.sh`): a syscall in a
loop costs 1.13 RUNs of 6.2 ms, about 1.15 round trips; starting a small
program costs about 100 RUNs and 370 pages. 2000 syscalls 14.3 s (local
13 ms), awk 1.5 s (0.17), 3 fork+exec 2.9 s (0.01), a seq|sort|md5sum
pipeline 8.5 s (0.04). The same on one machine with KWNODE_NET at 6.6, 31
and 81 ms scales with the round trip. Swap under memory pressure (sort in
256 MiB): 5.9 s on a local swap file, 129 s on the node's at page-cluster 3,
94 s at 6; streaming through swap 1.7 s, 95 s and 33 s. Those swapped pages
compressed 30x with zstd -1 (text).

On the way: a thread per RUN made a syscall 729 us (now 36), every task
moved to a remote CPU ran in the coherent mode (the CPU it left kept its
mm loaded, idle, and counted as running it), and log entries read as the
last mm's lost another mm's writes (a pipeline gave wrong output 1 to 2
runs in 10, a loader once read a stale ELF header; 50 of 50 correct since), a page fault
per page of fresh memory made `kbench mem` 48 s (now 0.21), the host's
check of every page before each run made `sieve` 1.39 s.

- kwtest (`--initrd base-test`) on a remote CPU, on both remote CPUs, and
  on a local and a remote CPU together: 0 failures. The A64 test guests and
  a fork/exec/pipe shell workload: identical outputs.
- Swap: a 400 MiB program in a 222 MiB guest, verified page by page: 2.3 s
  on a local CPU, 24-54 s on a remote one (each reclaimed page the node
  holds costs an interrupt and a round trip); about 280,000 pages out and
  625,000 in over three runs.
- GPU: in the Debian guest, `vulkaninfo` and the 11 programs of
  `test/vk/guest` (`vk/icd/build.sh`) pass on the node's RTX 4090
  (WebGPU adapter "nvidia lovelace"); `glmark2-es2 --off-screen` build:
  849, GL_RENDERER "virgl (NVIDIA GeForce RTX 4090/PCIe/SSE2)".

The harness (`kwemu-harness --remote`), 2-core VM, before the kernel path
(2026-12-03): sieve+fib 205 ms local, 192 ms remote, 556 ms at 40 ms;
zero-page readahead took sieve at 40 ms from 10.9 s and 502 round trips to
0.56 s and 16. A syscall round trip there: 284 us with a thread per RUN,
14.9 us with the core's executor thread.

Executors, guest MIPS (`node node/bench/executors.mjs`, medians of 3, the
2-core VM):

| benchmark | native kwemu | V8 JIT | Wasmtime 51 JIT |
| --- | ---: | ---: | ---: |
| sieve+fib | 675 | 737 | 918 |
| mem | 588 | 1418 | 1092 |
| fib | 615 | 1549 | 882 |
| fp | 253 | 505 | 251 |
| sha | 681 | 2337 | 1886 |
| interp | 598 | 1945 | 1321 |

Wasmtime (Cranelift) runs kwemu's JIT correctly, 1.4-3.2x the native
kwemu, but V8 is faster on 4 of 6 and compiles faster (Wasmtime: 118 ms of
522 on fp). Neither is kwnode's executor yet: that needs a wasm build of
exec.zig behind the RUN loop.

## Not done

- **DEVICE_PRIVATE memory** (remote RAM the kernel's own mm manages):
  ZONE_DEVICE needs MEMORY_HOTPLUG and SPARSEMEM_VMEMMAP, and arch/wasm is
  flat (no kernel page tables). Device-private pfns are never accessed as
  memory, only their struct pages, so a flat vmemmap over a block reserved
  at the top of RAM could satisfy vmemmap_populate(); then a driver whose
  migrate_to_ram() asks the host. A few hundred lines of arch code; not
  attempted.
- **CPU and memory hotplug**: nodes attach at boot only.
- **Answering syscalls on the node, and local and remote CPUs speeding each
  other up** (the research track): a syscall costs a round trip, which
  over the internet is the whole cost of syscall-heavy work. Candidates:
  syscalls that need no kernel state (getpid, clock_gettime, sched_yield)
  answered by the node from a copy the kernel keeps current; file reads of
  read-only image pages served from the node's copy of the distro image;
  futexes between threads on the same node.
