<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwnode: rent a machine's cores, memory and GPU to a guest

kwnode runs on another machine and gives an unkernel guest that machine's
cores (as more CPUs), memory (as swap) and GPU (as the guest's Vulkan and
GL renderer). The wire protocol is [PROTOCOL.md](PROTOCOL.md).

```sh
zig build                                  # zig-out/bin/kwnode
zig-out/bin/kwnode --config kwnode.toml    # --check: validate and exit
node js/cli.ts --cpus 2 --node 'ws://HOST:7443/#token=SECRET'
```

```toml
# kwnode.toml
cores = 4                  # 1-32, at most this machine's
ram   = "16G"              # page caches (256 MiB per core) and the rest as swap
gpu   = true               # serve gpu_vk (and gpu_gl) to guests
gpu_vk = "tcp:127.0.0.1:10210"   # test/vk/relay.mjs: VkRenderer on headless Chromium's WebGPU
gpu_gl = ""                # a vtest stream server (test/gl/stream-relay.js), empty: no GL
listen = "0.0.0.0:7443"
token  = "change-me"       # required; clients present it in their hello
allow_origins = ["https://unkernel.example"]   # browsers' Origin ("*": any)
name = "kwnode"
```

kwnode refuses a config that asks for more cores or memory than the machine
has, or has no token. It serves WebSocket (`ws://`; put TLS in front, e.g.
a tunnel or a reverse proxy, for a page served over https) and raw TCP on
the same port. One guest leases it at a time.

| File | What |
| --- | --- |
| `src/main.zig` | the daemon: config, the listener, sessions, the lease, GPU relays, the swap store's messages |
| `src/config.zig` | kwnode.toml (a flat TOML subset) |
| `src/proto.zig` | frames, page encodings, the transport and KWNODE_NET |
| `src/exec.zig` | a remote core: kwemu (the native library) on shadow page tables |
| `src/swap.zig` | the swap store |
| `src/wasmtime_host.zig` | `kwemu-wasmtime`: kwemu's wasm build with its JIT on Wasmtime (`-Dwasmtime=DIR`) |
| `bench/executors.mjs` | the executors compared on the kwemu benchmark guests |

Tests: `zig build kwnode-test` (unit tests, then `test/kwnode.test.ts`: the
config checks, handshake, lease, GPU streams, simulated delay, and the
harness's guests on a remote core against local runs).

## Remote cores

A remote CPU is a CPU of the SMP kernel (`KW_REMOTE_CPUS`) whose user code
runs on a node core: the kernel runs on it here as on any CPU, and where
`user_mode_loop()` would call `kw_run()` it calls the host
(`wasm_remote_run()`, JSPI), which does one RUN/EVENT round trip
(`js/core/kwnode-cpu.ts`). They come after the `--cpus` local CPUs and boot
isolated (`isolcpus=`): `taskset -c N` or `numactl` puts work there.

- The kernel keeps every page. The node keeps copies on its own page
  tables (shadow tables): a page it lacks is a KW_EV_FAULT, which ends the
  RUN; the kernel handles it and the next RUN carries the page and its
  neighbours (a 64 KiB block, doubling up to 1 MiB on sequential misses).
- Writes are tracked on the node (the first write to a page faults there
  only) and come back with every EVENT as XOR against the copy sent. A
  writable page goes out writable only if its PTE is dirty, so the kernel
  sets D first.
- Before each RUN the host walks the PTE of every page the node holds and
  compares the page with what it sent: a page unmapped or moved is
  invalidated, one whose permissions or bytes changed (copy_to_user, a COW
  break, mprotect) goes again. No kernel hook is needed for that; the cost
  is a scan of up to 16 MiB per RUN.
- An IPI to a remote CPU (a TLB flush, a reschedule) becomes INTERRUPT:
  the node stops and returns its dirty pages, which land in the frames they
  came from before the CPU answers the flush (the frames are freed only
  after that answer).
- ptrace single-step and the profiler run on the local kwemu.
- The node's executor is the native kwemu (no JIT).

What does not work yet:

- Threads of one process across local and remote CPUs, or across two
  remote cores: each core's copies are its own, and writes reach other
  CPUs only at events. Isolation keeps the scheduler from doing that; a
  user who pins threads that share memory across them gets stale data.
- Worker mode, snapshots with remote CPUs, CPU hotplug (a reboot attaches
  and detaches nodes), the grace window (a lost node gives its tasks
  SIGILL).

## Remote memory

The lease's memory beyond the cores' page caches is a swap store on the
node: the SDK attaches it as the last disk (`NodeSwapDisk`) and turns it on
with `mkswap` and `swapon` (needs a kernel with `CONFIG_SWAP`). `free`
shows it as swap, not RAM: memory that the kernel addresses directly has
to be in the wasm memory.

## Remote GPU

With `gpu = true` the node relays the guest's Vulkan (vsock port 1018) and
virgl (1019) streams to its renderers byte for byte. The renderer is the
SDK's own (VkRenderer on WebGPU, `test/vk/relay.mjs` in headless Chromium)
on the node's GPU.

## Measurements (2026-12-03)

2-core x86-64 VM, loopback; the harness (`kwemu-harness --remote`), so no
kernel. Output and exit status identical to local runs in every case.

| benchmark | local | remote, loopback | remote, 40 ms RTT | round trips |
| --- | --- | --- | --- | --- |
| sieve+fib | 205 ms | 192 ms | 556 ms | 16 |
| kbench mem | 169 ms | 390 ms | 1838 ms | 57 |
| kbench fib | 46 ms | 87 ms | 264 ms | 10 |
| kbench fp | 529 ms | 549 ms | 793 ms | 12 |
| kbench sha | 290 ms | 282 ms | 656 ms | 18 |
| kbench interp | 323 ms | 327 ms | 528 ms | 10 |

Fresh anonymous memory dominated before reserved pages went out as zero
pages with readahead (sieve at 40 ms: 10.9 s, 502 round trips). `kbench
mem` still writes back 104 MiB: every EVENT carries the pages written since
the last one.

Executors, guest MIPS (`node node/bench/executors.mjs`, medians of 3):

| benchmark | native kwemu | V8 JIT | Wasmtime 51 JIT |
| --- | ---: | ---: | ---: |
| sieve+fib | 675 | 737 | 918 |
| mem | 588 | 1418 | 1092 |
| fib | 615 | 1549 | 882 |
| fp | 253 | 505 | 251 |
| sha | 681 | 2337 | 1886 |
| interp | 598 | 1945 | 1321 |

Wasmtime (Cranelift) compiles more slowly than V8: 118 ms of 522 on fp.
