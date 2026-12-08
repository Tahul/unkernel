<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwnode: rent a machine's cores, memory and GPU to a guest

kwnode runs on another machine and gives an unkernel guest that machine's
cores (as more CPUs), memory (as swap) and GPU (as the guest's Vulkan and
GL renderer), its local services (the shared tree's NFS server) and its
programs, run natively. The wire protocol is [PROTOCOL.md](PROTOCOL.md).

```sh
zig build                                  # zig-out/bin/kwnode; -Dwasmtime=DIR adds the Wasmtime executor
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
gpu_frames = "tcp:127.0.0.1:10213"    # relay.mjs --frames-port: Vulkan frames encoded here; empty: read back
display = "unix:/Users/kwuser/Library/Application Support/kwdisplay/kwdisplay.sock"  # macOS: kwdisplay (DISPLAY.md); empty: none
executor = "native"        # or "wasmtime": kwemu's JIT on Wasmtime (a build with -Dwasmtime); "hvf": the CPU (macOS; Executors)
listen = "0.0.0.0:7443"
token  = "change-me"       # required; clients present it in their hello
allow_origins = ["https://unkernel.example"]   # browsers' Origin ("*": any)
name = "kwnode"
services = ["nfs=tcp:127.0.0.1:2049"]   # name=tcp:HOST:PORT, name=tcp:HOST:LO-HI (as name:PORT), name=tcp:A.B.C.D/LEN:LO-HI (as name:IP:PORT) or name=unix:PATH guests may reach (SERVICE streams)
exec = true                # run programs for guests (EXEC streams; Remote execution); default false
# grace: reserved for a reconnect window; does nothing yet
```

A page served over https may only open `wss://` connections. Put
Tailscale's TLS in front of kwnode, tailnet only (not Funnel): `tailscale
serve --bg --tls-terminated-tcp=7444 tcp://<tailscale IP>:7443`; the URL is
then `wss://<node>.<tailnet>.ts.net:7444/#token=…` (the first connection
waits about 30 s for the certificate), and `allow_origins` lists the
page's origin, e.g. `["https://unkernel.example"]`. `tailscale serve
--tls-terminated-tcp=7444 off` removes it.

kwnode refuses a config that asks for more cores or memory than the machine
gives (its CPUs and memory, within its cgroup's `cpu.max` and `memory.max`
in a container; on macOS hw.memsize), or has no token. It runs on Linux and
macOS (macOS nodes, below). It serves WebSocket (`ws://`; put TLS in
front, e.g. a tunnel or a reverse proxy, for a page served over https) and
raw TCP on the same port. Several guests lease it at once, each part of its
cores and memory (the SDK leases a core count's share of the free memory);
a guest uses several nodes, their cores one CPU range after another.

| File | What |
| --- | --- |
| `src/main.zig` | the command line, the config checked against the machine, the listener |
| `src/machine.zig` | what the machine gives: CPUs and memory, within its cgroup's limits (sysctl and the VM statistics on macOS) |
| `src/config.zig` | kwnode.toml (a flat TOML subset), the services' names and ranges |
| `src/session.zig` | a connection: its handshake, its frames dispatched, its teardown; the hello watchdog |
| `src/lease.zig` | leases: the cores and memory shared between guests, joins, which connection runs each core, the swap store's messages |
| `src/stats.zig` | STATS: frames counted by type and direction, the reply's JSON |
| `src/runner.zig` | a core's executor thread: its RUNs, so that INTERRUPT is read meanwhile |
| `src/relay.zig` | GPU and SERVICE streams: bytes relayed to a local socket, on a thread of their own |
| `src/proc.zig` | EXEC streams: a program's stdio, signals and exit, on a thread of its own |
| `src/sandbox.zig` | the EXEC sandbox: bubblewrap once, the zygote's client, a program's stdio |
| `src/sandbox_darwin.zig` | the EXEC sandbox on macOS: posix_spawn under sandbox-exec, a pty as controlling terminal (`kwnode --ctty`), guest paths onto shared volumes |
| `src/zygote.zig` | the zygote in the sandbox: a PID and mount namespace per program, the drop to kwuser, its exec |
| `src/proto.zig` | frames and page encodings |
| `src/transport.zig` | the connection: raw TCP or WebSocket, KWNODE_NET, keepalive |
| `src/exec.zig` | a remote core: kwemu on shadow page tables, write tracking, lazy write-back, on either executor |
| `src/wasmtime_exec.zig` | the Wasmtime executor: a store per core, the host of kwemu's JIT imports (`wasmtime_stub.zig` without `-Dwasmtime`) |
| `src/exec_wasm.zig` | the wasm64 module it runs: kwemu with its JIT, embedded in kwnode |
| `src/swap.zig` | the swap store |
| `src/volume.zig` | volumes: block images, their claims and I/O pool, shared volumes' exports and change watcher |
| `src/fsevents.zig` | a shared volume's change watcher on macOS: FSEvents as inotify's records |
| `src/pack.zig` | pages packed for the wire (zero pages, deflate) on contiguous buffers |
| `src/docker.zig` | a guest's attached containers removed with its lease |
| `src/wasmtime_host.zig` | `kwemu-wasmtime`: the kwemu harness's JIT build on Wasmtime |
| `src/wasmtime_common.zig` | what those two share: the engine's features, errors, function types |
| `src/log.zig`, `src/sys.zig` | the log (a line on stderr per event); raw system calls' results as errors |
| `src/os.zig`, `src/os_darwin.zig` | the system calls of the portable code: std.os.linux's on Linux, libSystem's under the same names and conventions on macOS |
| `macos/install.sh` | a macOS node's setup: kwuser, the LaunchAgent, the exports, nfsd (macOS nodes) |
| `deploy.sh` | `node/deploy.sh BUILD HOST...`: this checkout onto Linux machines that run it as systemd units (kwnode, kwhead, the GPU relays, kwapp), built on BUILD, each unit checked after its restart |
| `smi-relay.mjs` | `gpu_smi`: this machine's `nvidia-smi`, read-only queries only |
| `kwapp` | a program on the GPU in a headless X server, its screen streamed as NVENC video (Native GPU apps) |
| `bench/executors.mjs` | the executors compared on the kwemu benchmark guests |
| `bench/frames.mjs` | the node's hot paths without a kernel: RUN/EVENT round trips, swap store throughput, STATS, a SERVICE stream (`--echo`), the node's CPU per operation |
| `bench/remote.sh` | a node's CPU (and with `--swap` its swap) against local ones in a booted guest, and a pipeline's output checked |
| `bench/app.mjs` | a native GPU app from a client: frame rate, bitrate, latencies (`bench/app-probe.py`: the probe window), `--view`, `--png` |
| `bench/traffic.mjs` | a booted guest's workloads on the node's CPU: wall time, round trips, bytes by frame type, and where the time went (Traffic) |

The SDK side: `js/core/kwnode.ts` (the client; the head uses it too) and
`js/core/kwnode/`, createKernel's `nodes`, `head`, `nodeCores`, `nodeSwap`,
`nodeStats` and `onApp`, and the CLI's `--node`, `--node-cores`,
`--node-stats`, `--head`:

| File | What |
| --- | --- |
| `nodes.ts` | createKernel's `nodes` and `head` on a guest: what each node serves, and when |
| `cores.ts` | a node's cores leased for remote CPUs, as the kernel's worker joins them |
| `cpu.ts`, `pages.ts` | a remote CPU (`wasm_remote_run`), its RUN frames and page encodings |
| `swap.ts` | a lease's swap store as the guest's disk |
| `gpu.ts`, `frames.ts` | the guest's GPU ports on the node's renderers; Vulkan frames decoded in the page |
| `service.ts`, `network.ts` | a guest TCP connection as a SERVICE stream; /kw, the node addresses and the kw network |
| `exec.ts`, `app.ts`, `bytes.ts` | EXEC streams; native GPU apps (`openApp`); the streams' records |
| `head.ts` | the guest's link to a kwhead |
| `report.ts` | `nodeStats()` and the CLI's `--node-stats` |
| `commands/` | the guest's `kwrun` (direct, or through the head), `kwtop`, `kwapp` and `nvidia-smi` |

`js/core/net-services.ts` relays a service's guest connections from the
kernel's worker to the thread that holds the nodes. Tests (`pnpm
test:kwnode`): `test/kwnode-sdk.test.ts` (no node) and
`test/kwnode-live.test.ts` (a loopback node: `zig build` first; kwrun as
root, set up as in Remote execution; on macOS EXEC of macOS's programs
instead, as the test's user). The kernel side: `KW_REMOTE_CPUS` in arch/wasm
(kernel/patches/linux).

Tests: `zig build kwnode-test` (unit tests: config, page encodings,
WebSocket messages, the swap store, a core's evictions; then
`test/kwnode.test.ts`: the config checks, handshake, leases, GPU and
service streams, simulated delay, STATS, the harness's guests on a remote
core against local runs, and EXEC (as root, on a machine set up as in
Remote execution; on macOS as the test's user; skipped elsewhere); Linux
and macOS). The kernel paths were checked by hand (Measurements, below).

STATS (PROTOCOL.md, Statistics) reports the frames by type and direction
since the node started and per lease, and each leased core's RUNs, time
executing, pages in, written pages out and EVENTs.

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
- Out of frames, a core forgets its clean pages and the address spaces,
  tables included, that hold no written page (a process that exited
  leaves its space behind); they fault in again.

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
- The native executor has no JIT; the Wasmtime one compiles slowly (Measurements).
- No snapshots with remote CPUs, no CPU hotplug (a reboot attaches and
  detaches nodes), no grace window (a lost node gives its tasks SIGILL).

## Remote memory

The lease's memory beyond the cores' page caches is a swap store on the
node: the SDK attaches each node's as one of the last disks (`NodeSwapDisk`,
on a connection of its own that joins the lease, in the kernel's thread, so
swap I/O never waits behind GPU stream frames; requests in flight are not
ordered, as the block layer's are not, and a read does not wait for an
earlier write's packing) and turns it on with `mkswap` and
`swapon`, with `vm.page-cluster` 6 and cluster readahead (`vma_ra_enabled`
false: 64-page windows, where VMA readahead read 61-66 KiB per round trip;
+12-47% sequential swap-in, 2026-12-07): swap over a link is bound by round
trips, not bandwidth. `free` shows it as swap, not RAM: memory that the kernel
addresses directly has to be in the wasm memory. The store is one
mapping of the node's memory, committed as pages are written; zero and
discarded pages are given back, and it ends with the lease.

A node lost (2026-12-07, `kill -9` under memory pressure, 4 of 4 guests
kept running; before: "Attempted to kill init!"): the pages it held are
gone, and the processes they belonged to get SIGBUS when they touch one,
as after a hardware memory error. The guest goes on. PID 1 has none
there: with a node's swap the SDK boots with `kw.lock_init`, and the
kernel makes PID 1's mappings `VM_LOCKED` from its exec on (a few MiB).
When the leasing connection ends, the SDK runs `swapoff` on the node's
disk (again while kwtty, itself maybe hit, comes back): the kernel then
replaces the swap entries it cannot read with poisoned ones and stops
using the disk, instead of failing I/O on it for minutes. A node that
stops answering without closing (no FIN) is only noticed when its
connection ends.

## Remote GPU

With `gpu = true` the node relays the guest's Vulkan (vsock port 1018) and
virgl (1019) streams to its renderers byte for byte: VkRenderer on WebGPU
in headless Chromium (`test/vk/relay.mjs --gpu` uses the machine's own
Vulkan device instead of SwiftShader), and the native `virgl_test_server`
behind `test/gl/stream-relay.js` and vtest-bridge's helper. On a container
with an NVIDIA driver, Vulkan needs GLVND's `libEGL.so.1` (the driver loads
it), and Chromium needs `--disable-vulkan-surface` (relay.mjs passes it).
Vulkan frames: with `gpu_frames` (relay.mjs `--frames-port`) the renderer
offers external present, encodes each presented image (WebCodecs in the
relay's Chromium: H.264, else VP8), answering the present once its picture
is queued (only the newest picture waits for a busy encoder; encode to
output takes 8.8-9.5 ms median on the RTX 4090 at 720p and 1080p,
2026-12-06), and the page decodes the stream (js/core/kwnode/frames.ts)
for its compositor's external buffers: no pixels go through the guest. Its
hello says `external.frames`, so the ICD commits at once and waits for a
present's reply only before it renders into that image again. A frames
client whose socket holds more than 512 KiB misses frames up to the next
key frame, asked for when it drains. The page resolves the newest decoded
frame at each commit, so a frame shows one commit late (the last one of a
burst at the next commit).
GL: `gpu_gl` points at `test/gl/stream-relay.js --listen PATH --relay
ws://127.0.0.1:PORT/`, in front of `vtest-bridge helper --server SOCK
--port PORT` and virglrenderer 1.3.0's `virgl_test_server
--use-egl-surfaceless --no-fork --multi-clients --socket-path SOCK`
(`gl/wasm/build.sh native`; Ubuntu 24.04's `virgl-server` 1.0.0 answers
protocol version 2, which the bridge refuses). With the NVIDIA driver and
Mesa both installed,
`__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json`
makes the server use NVIDIA's EGL. The page leaves guest GL to a resource
machine with `gpu` ticked: no WebGL renderer, no virtio-gpu device (the
vtest link only), `kw.gl=1` on the command line. RTX 4090 over a 36 ms
round trip (2026-12-05): glmark2-es2 `--off-screen` 10, most scenes 13-14
fps (two round trips a frame; GL frames are read back).

Without it, and for GL, frames come back as pixels (readback). DDNet's
menu over a 53 ms internet round trip (2026-12-05): 4-10 fps read back,
46-47 fps as frames, 0.15 ms per present in the guest, a few hundred
bytes per frame.

## The shared tree

`/kw` is one tree, at the same path on every machine and in the guest:
power-gpu exports `/srv/kw` over NFSv4.2 (knfsd) and bind-mounts it at
`/kw`; ipseity mounts it at `/kw` over the tailnet; the guest mounts it as
power-gpu's shared volume `kw` (Volumes, below: `kw=/srv/kw:/kw`). `/kw/home/<user>` is a user's home,
`/kw/data` shared data. Every write is the user `kwuser` (uid and gid 2900
on every machine): the export squashes all clients to it, so the guest's
root and a node's programs own the same files.

```sh
# the server (power-gpu): nfs-kernel-server
groupadd -g 2900 kwuser && useradd -r -u 2900 -g 2900 -M -d /kw/home/user -s /usr/sbin/nologin kwuser
mkdir -p /srv/kw/home/user /srv/kw/data /kw && chown -R kwuser:kwuser /srv/kw
O=rw,no_subtree_check,all_squash,anonuid=2900,anongid=2900
echo "/srv/kw 100.120.65.76($O) 100.93.67.108($O)" >> /etc/exports   # 127.0.0.1: kwnode's (Volumes)
printf '[nfsd]\nvers3=n\n' > /etc/nfs.conf.d/kw.conf       # NFSv4 only
echo '/srv/kw /kw none bind 0 0' >> /etc/fstab && mount /kw
systemctl restart nfs-server
# a client (ipseity): nfs-common, the same kwuser
echo '100.120.65.76:/srv/kw /kw nfs4 vers=4.2,_netdev,nofail,x-systemd.mount-timeout=30s 0 0' >> /etc/fstab
mount /kw
```

Only loopback and the two tailnet addresses may mount it. No export is
`fsid=0`: each is mounted by its own path (`/srv/kw`), so the node's other
shared volumes are reachable too. Loopback, which kwnode exports, is
`insecure` (a source port above 1023): kwnode relays the guest's NFS from
an ordinary socket. A guest that holds a lease on power-gpu's kwnode can
thus read and write all of `/kw`, as its token's holder can anyway.

1 GiB with `dd` (`conv=fsync` writes, reads after dropping caches;
2026-12-07; the tailnet link 21 ms, ipseity's disk shared with other
work):

| | write | read |
| --- | ---: | ---: |
| ipseity, `/kw` over NFS | 61 MB/s | 52 MB/s |
| ipseity, its own disk | 315 MB/s | 717 MB/s |
| power-gpu, `/kw` (the bind mount) | 90 MB/s | 191 MB/s |
| power-gpu, its own disk | 359 MB/s | 213 MB/s |

Guest side, for a node from before volumes (with them, Volumes below): the
SDK (`js/core/kwnode/network.ts`) serves the first node's
`nfs` service at `10.0.2.4:2049` in the guest's network, each guest TCP
connection a SERVICE stream (in worker mode the worker's network relays
them to the thread that holds the node, `js/core/net-services.ts`), and
once kwtty answers mounts it as root with `mount -t nfs4 -o
vers=4.2,lookupcache=positive 10.0.2.4:/ /kw` (one `[host] /kw` line
either way; without `lookupcache=positive` a file another machine made
stays missing in the guest until its attribute cache expires, up to a
minute). The kernel has the
NFSv4.2 client (no v2, v3 or v4.0). From the Debian guest on the Mac to
power-gpu (8 ms round trip; 100 MiB `dd`, 2026-12-07): 23 MB/s written
(`conv=fsync`), 43 MB/s read after dropping caches.

## Volumes

A node lists storage that guests mount, each volume in a directory of its
own choosing (not `/kw`):

```toml
volumes = ["kw=/srv/kw:/kw", "work=/srv/kw-volumes/work", "home=/srv/kw-volumes/disks:200G:block"]
```

`NAME=DIR[:SIZE][:/GUEST/PATH][:block]`. Every guest of the node mounts
each one at its path (default `/mnt/NODE/NAME`), where `df -h` lists it,
as soon as the node is connected (no reboot):

```
10.0.2.100:/srv/kw                  3.6T  651G  2.8T  19% /kw
10.0.2.100:/srv/kw-volumes/work     3.6T  651G  2.8T  19% /mnt/power-gpu/work
/dev/wdb                            196G   28K  196G   1% /mnt/power-gpu/home
10.0.2.101:/srv/kw-volumes/scratch  407G  340G   47G  89% /mnt/ipseity/scratch
/dev/wdc                             20G   24K   20G   1% /mnt/ipseity/disk
```

- **Shared** (the default): DIR itself, plain files on the node, which
  every guest of the node, and its programs (kwrun, Docker), see at once.
  kwnode exports it with the node's NFS server (`nfs-kernel-server`; it
  writes `/etc/exports.d/kwnode-NAME.exports` at start, for 127.0.0.1, all
  users squashed to kwuser) and the guest mounts it over NFSv4.2 through
  the node's `nfs` service, at the node's own address in the guest's
  network (port 2049 there). While one guest alone uses a file, the
  server's delegation lets it work on it locally; when another touches
  it, the server recalls it and the change shows. kwnode watches the
  tree (a WATCH stream: inotify on each directory, changes gathered for
  20 ms) and the guest's kernel turns each change another machine made
  into the guest's own inotify event (`/proc/kw-notify`, which `kwbox vol
  notify` writes): editors and file watchers see other guests' writes. With
  a data disk, file data is kept there across boots (FS-Cache, `-o fsc`,
  `kwbox vol fscache`). `df` shows the node's file system; SIZE does not
  apply.
- **Block** (`:block`): DIR/NAME.img, a sparse ext4 image of SIZE that
  kwnode makes with `mkfs.ext4` the first time (lazy: a terabyte in under
  a second; `e2fsprogs`) and grows when SIZE is raised (the guest grows its
  file system as it mounts it; shrinking is refused). One guest at a time
  claims it (another is told who holds it); the claim lasts while its
  connection does and 60 s after, so a reload or a lost link takes it up
  again, and kwnode keeps it across its own restarts (DIR/NAME.meta). The
  guest attaches it while it runs (kwblk hotplug), mounts it as ext4 and
  trims it hourly (the node punches the holes out of the image). Its
  requests go many at once (the kernel's queue of 32, 512 KiB each, 4 MiB
  of readahead), zero pages cost a bit, and they are deflated while the
  link is slower than deflate (60 MB/s). The file system runs in the
  guest: a file's metadata, once read, costs nothing more on the wire. A
  local cache keeps what was read and written (OPFS in the browser, a
  quarter of the page's quota; `~/.cache/unkernel/volumes` with the CLI,
  20 GiB), write-through and valid while the image and its generation
  are those it was made under (the generation changes when another
  client claims it, or when the image changed outside kwnode: its mtime).
  A lost node is waited for 60 s (I/O pauses, then resumes on the claim),
  then I/O fails and ext4 remounts read-only.
- **The data disk** on a block volume (CLI `--data-node NODE:NAME`, the
  page's Settings, Data disk): the guest's root changes and `/data` live
  on the node, the same system from any browser or machine. A volume as
  kwnode made it is used as it is (`kw.data=LABEL` tells the guest's init);
  the page can move this browser's data disk there once (its copy is
  kept); a volume that holds anything else is refused.

Guest side: `js/core/kwnode/volumes.ts` (mounts), `volume.ts` (the block
disk, its cache, the data disk), `guest/src/kwvol.c` (`kwbox vol`); the
kernel's kwblk adds and removes disks at run time, and
`arch/wasm/kernel/kwnotify.c` is `/proc/kw-notify`. The CLI's `--no-volumes`,
`--volume NODE:NAME` and `--volume-cache SIZE`, the SDK's `volumes` and
`dataVolume` options, and the page (a machine's window, Storage; Settings,
Data disk) choose them.

## Remote execution

With `exec = true` (OFFER bit 8) a guest runs this machine's programs
natively: `kwrun` in the guest opens an EXEC stream (PROTOCOL.md, Remote
execution). Each stream runs on a thread of its own. The sandbox is built
once, at start: bubblewrap (run as root, Ubuntu's AppArmor refusing user
namespaces to other users) around the zygote (`kwnode --zygote`,
`src/zygote.zig`), which starts every program. Each program runs:

- as `kwuser`, with no groups, no capability in any set (the bounding
  set included) and `no_new_privs`; the guest's environment takes effect
  only then, never in a process that runs as root;
- seeing this machine's `/usr`, `/etc` (and `/bin`, `/lib` and the like)
  read-only, so its native programs run, `/kw` read-write, a private
  `/tmp`, its own `/proc` and `/dev`, and nothing else (no `/root`,
  `/home`, `/run`, kwnode's files); network as the machine's;
- in its own PID and mount namespace (it is PID 2, its init PID 1), its
  own session and process group, with no descriptor of kwnode's; it dies
  with kwnode.

A program costs the zygote's fork and its exec, not a new sandbox or a
fork of kwnode (2026-12-07, `true`: 1.5 ms on power-gpu, 2.1 ms on
ipseity, against 9.8 and 27.4 ms with bubblewrap, setpriv and env per
program; on ipseity 1.9 ms against 64 ms once kwnode held 1 GiB of swap).
The zygote runs as kwuser with the capabilities it needs (namespaces, the
drop, signals): a program's NFS access checks in `/kw` are then cached
from one program to the next, where as root's child each program paid a
round trip to the server (21 ms from ipseity) for its directory alone.

On Linux, kwnode refuses to start with `exec = true` unless it runs as root and
finds `/usr/bin/bwrap` (`apt install bubblewrap`), the user `kwuser` and
`/kw`. A program runs what this machine can run (amd64 here);
through the head, the node is chosen by the program's ELF architecture
among others (The head).

Guest side: `kwrun [-n] [--on NODE] [--] CMD [ARGS...]` (a host command;
`kwrun --list` lists the nodes) runs on the first node that offers exec,
or NODE, with the guest process's stdio (a terminal if its stdin and
stdout are one), `TERM`, `LANG`, `LC_*`, `KW_*`, `HOME=/kw/home/<user>`
and a standard `PATH`, in the guest's directory if it is under `/kw`, else
in the home (made if missing). Its exit status is the program's; a
program killed by a signal kills kwrun by it. kwrun reads stdin, a
terminal's typeahead too (`-n`: none, as `ssh -n`). Ctrl-C (SIGINT), and
kwrun's HUP, QUIT and TERM, go to the program's process group, as ssh
passes them on; a program that traps INT finishes its way. kwrun killed
(SIGKILL) closes the stream: the node hangs the program up. A program costs one
round trip plus its spawn (the request goes with the OPEN). From the
Mac (2026-12-07), the SDK's EXEC of `true`: power-gpu 14.9 ms at a
5.2 ms ping, ipseity 52.7 ms at 25.2 ms (the sandbox's spawn is the rest);
`kwrun -n true` in the Debian guest on power-gpu 19-38 ms, median 27;
`gzip -9` of 20 MiB of random data 461 ms natively against 2415 ms in the
guest (reading it over NFS), `seq 1 2000000 | awk` 291 ms against
1993 ms.

## Native GPU apps

With `exec = true` and `gpu = true` (OFFER bit 9) EXEC programs also see
the GPU's devices (`/dev/nvidia*`, `/dev/dri`), so a program runs on the
machine's GPU with NVIDIA's own driver and its window streams to the
client as video. This is the path for native programs; emulated ones keep
guest Vulkan and GL (Remote GPU).

`kwapp [--size 1920x1080] [--fps 120] [--codec h264|hevc] [--bitrate 30]
[--] CMD [ARGS...]` (this directory; installed by hand as
`/usr/local/bin/kwapp`) runs as the EXEC program and:

- starts Xvfb on a free display, reachable only through its socket in the
  sandbox's private `/tmp`, with requests up to 127 MiB (`-maxbigreqsize`:
  a frame in one PutImage, see below); with no window manager, each
  top-level window the program maps is moved to fill the screen and given
  the keyboard;
- runs CMD there: Vulkan presents to Xvfb directly; GLX goes to the GPU
  through VirtualGL's faker on an EGL device (`LD_PRELOAD`, as `vglrun -d
  egl`), Xvfb's own GLX being Mesa's in software;
- grabs the screen at `--fps` (ffmpeg's x11grab) and encodes it with NVENC
  for low latency: preset p1, `-tune ull`, zero latency, no B-frames, one
  key frame then intra refresh (the stream is TCP: nothing is lost), VBR
  capped at `--bitrate` Mbit/s with a two-frame buffer;
- writes records `u32 length (type included), u8 type, payload` on stdout:
  1 CONFIG (JSON: the WebCodecs codec string, width, height, fps, title,
  the avcC or hvcC in base64), 2 FRAME (`u8 key, f64 encoded` (its wall
  clock, ms), then one access unit of length-prefixed NAL units), 3 PONG
  (`f64 sent, f64 now`);
- reads input lines on stdin, into the X server (XTEST): `m X Y`, `b
  BUTTON 1|0` (4 and 5 scroll), `k KEYSYM 1|0` (an X keysym name), and
  `p T` (a PONG with T). At stdin's end it stops the program; its exit
  status is the program's (128+N for signal N: 143 when kwapp stopped it,
  137 when the program outlived SIGTERM by 5 s and was killed).

The machine needs `xvfb`, `ffmpeg` with NVENC, `python3-xlib` and, for GL,
`virtualgl` (power-gpu: VirtualGL 3.1.5's deb). SDK side:
`js/core/kwnode/app.ts`, `openApp(node, {argv, env, cwd, size, fps, codec,
bitrate})`: CONFIG and FRAME as callbacks (ready for a VideoDecoder),
`input(line)`, `ping()` and `clock` (the best round trip and the node's
clock offset), `close()`, `exit`.

Guest side: `kwapp [--on NODE] [--size WxH] [--fps N] [--codec h264|hevc]
[--bitrate MBIT] [--] CMD [ARGS...]` (a host command,
`js/core/kwnode/commands/kwapp.ts`, offered when a node has OFFER bit 9) runs CMD on
the first such node, or NODE, in /kw as `kwrun` does, and hands the session
to createKernel's `onApp`, which shows it; its exit status is CMD's, and
Ctrl-C or closing the window stops CMD (143). The stream goes to the node
directly, with a head too (the head's output ring and its round trip are
no place for video). Without `onApp` (the CLI) kwapp says so and exits 1.
The page (`web/src/kwapps.ts`) opens a desktop window at the first CONFIG,
the stream's size scaled to fit: a canvas, drawn in a VideoDecoder's
output callback (hardware preferred, `optimizeForLatency`); keys go as the
X keysym names of the US layout's keys, the pointer and buttons (wheel: 4
to 7) at the stream's coordinates; its corner button shows frames a
second, decode time, bitrate and encoded to shown. createKernel runs the
nodes on its own thread, the page's in worker mode too, so nothing crosses
to the kernel's worker.

`node node/bench/app.mjs URL [--secs 10] [--codec h264|hevc] [--png FILE]
[--view] (--probe | -- CMD...)` decodes the stream with this machine's
ffmpeg (`--view`: shown by ffplay, view only; `--png`: the last frame).
`--probe` runs `bench/app-probe.py`, a window that draws its wall clock in
milliseconds as 42 squares and flips a square at each key press: drawn to
encoded (the node), drawn to decoded here (motion to photon, through the
pings' clock offset) and key press sent to the decoded picture that shows
it (input to photon, on this clock alone).

Mac (Apple silicon, ffmpeg 8.1 decoding in software) to power-gpu (RTX
4090, driver 580; 3 ms round trip over Tailscale), 1920x1080 at 120 fps,
H.264, 2026-12-07:

| What | Median | p95 |
| --- | --- | --- |
| frames delivered | 120.0 fps | |
| NVENC encode, a 1080p frame (ffmpeg `-benchmark_all`, H.264 and HEVC) | 3.2 ms | 3.6 ms |
| drawn to encoded (waiting for the grab, grab, encode) | 5.6 ms | 6.6 ms |
| encoded to arrived on the Mac | 3.0 ms | 4.2 ms |
| encoded to decoded on the Mac | 4.2 ms | 5.1 ms |
| motion to photon (drawn to decoded) | 9.8 ms | 11.2 ms |
| input to photon (key press sent to the decoded picture) | 16.8 ms | 18.4 ms |

The goal for input to photon, two round trips and 15 ms, is 21 ms here.
HEVC measures the same within 1 ms. With the Mac loaded (load average
19) the medians grow 2 ms and the p95s to 20-30 ms, all in its decoder.
Bitrates: the probe 0.1 Mbit/s, glmark2's 1080p scenes 7 Mbit/s,
`vkcube` filling the screen 30 Mbit/s (the cap); glmark2 renders at
359 fps on the RTX 4090 through VirtualGL, `vkcube` and glmark2 both
reach the client at 120 fps.

The page in headless Chromium on the Mac (software decoding), to
power-gpu, `kwapp --size 1280x720 --fps 60 vkcube`, inline and worker mode
alike (2026-12-07): 60 fps, decode 2.8-2.9 ms, encoded to shown 8.2-9.6 ms,
17.8 Mbit/s; xev saw the pointer at the stream's exact coordinates, the
button and the key; Escape quit vkcube (exit 0) and closing the window
stopped xev (143), each window going at the exit.

Tearing: x11grab's grab is one request, atomic in the X server, so a
frame the program presents in one request never tears. GL through
VirtualGL is one XShmPutImage a frame (0 of 480 grabs tore). NVIDIA's
Vulkan WSI puts a frame with PutImage, split at the X server's request
limit (4 MiB by default: two requests at 1080p, eight at 4K); with Xvfb's
limit at 127 MiB it is one. `node/bench/tear.c`, a Vulkan program
showing one colour a frame, through kwapp at 3840x2160 (power-gpu,
2026-12-07): 467 of 556 decoded frames torn before, 0 of 552 after. A
client that draws a frame in many requests (core X in strips) still
tears: there is no frame boundary to wait for. NVIDIA's Vulkan present to
Xvfb is slow (the frame's bytes through the X socket): 27 ms a present
at 1080p (37 fps), 109 ms at 4K (9 fps), whatever the present mode. Audio is not streamed. `openApp()` names its node; through the head, `kwrun kwapp …`
(or `kwrun --gpu`) goes to a node whose programs see the GPU (The head).

## macOS nodes

kwnode builds and runs on macOS (Apple silicon; `zig build`): a Mac lends
its cores (on the CPU itself: Executors), memory, services, volumes and its
command-line programs (`xcodebuild`, `swift`, `xcrun simctl`, Homebrew's)
as EXEC streams. The system calls go through `src/os.zig` (libSystem's
there, std.os.linux's on Linux); the EXEC sandbox is
`src/sandbox_darwin.zig`, the change watcher `src/fsevents.zig`.

A macOS node is the standard user `kwuser` (auto-login), and kwnode a
LaunchAgent in its GUI session, not root: programs reach the window server,
the keychain and the Mach services (CoreSimulator) that a login session
gives. `sudo node/macos/install.sh [KWNODE [CONFIG]]` sets it up once: the
user (`KWUSER_PASSWORD=…` also turns auto-login on; without it, `sudo
sysadminctl -autologin set -userName kwuser -password …`), `/usr/local/bin/kwnode`,
`~kwuser/.config/kwnode/kwnode.toml` (new: a random token, `exec = true`,
the NFS services, the volume `kw=/Users/kwuser/kw:/kw`),
`~kwuser/Library/LaunchAgents/dev.unkernel.kwnode.plist` (RunAtLoad,
KeepAlive, Aqua sessions only; its log `~kwuser/Library/Logs/kwnode.log`),
the shared volumes in `/etc/exports` and nfsd's MOUNT port; run it again
after changing the volumes. EXEC needs no privacy permission; a shared
volume under Desktop, Documents or Downloads needs Full Disk Access for
`/sbin/nfsd`.

What differs from Linux:

- **EXEC**: `exec = true` needs a user other than root and
  `/usr/bin/sandbox-exec`, nothing else. Programs run as the user kwnode
  runs as (kwuser; under another user, as on a developer's Mac, kwnode
  says so at start), each `posix_spawn`ed in a session and process group
  of its own, with no descriptor of kwnode's and every signal's default
  action, under `sandbox-exec` with a profile built at start: reads,
  programs, network and Mach services as the user's; writes only to the
  home (not `~/Library/LaunchAgents`), the shared volumes' directories,
  `/private/tmp`, `/private/var/folders` and the terminals. Setuid programs
  do not run in a sandbox (`sudo`, `su`; `ps` runs outside it). Nested
  sandboxes fail: `swift build` needs `--disable-sandbox`. No PID or
  mount namespace: a program sees the machine's processes and files, and
  what is left of its process group dies with it (not jobs a shell put in
  other groups, nor daemons). A pty program starts through `kwnode
  --ctty`, which makes the pty its controlling terminal (shells get job
  control, `/dev/tty` opens). Signal numbers and exit statuses are
  translated to Linux's on the wire (SIGUSR1 is 30 here, 10 there).
  Programs inherit kwnode's raised NOFILE limit.
- **Directory and environment**: the request's `cwd` under a shared
  volume's guest path (`/mnt/NODE/NAME`, or its configured path such as
  `/kw`) is the same place in the volume's directory; anything else (or a
  missing directory) is the home. The guest's environment, with `HOME`,
  `USER`, `LOGNAME`, `SHELL` and `TMPDIR` the user's, `PATH` the request's
  followed by `/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
  (those it lacks), and `DEVELOPER_DIR` kwnode's unless the request has one.
- **Shared volumes**: kwnode cannot write `/etc/exports`; it checks at
  start that each shared directory is exported and logs the line to add
  if not (install.sh writes them: one line per file system,
  `-mapall=kwuser 127.0.0.1`). macOS's nfsd serves NFSv3 only (no v4
  server), and v3 needs MOUNT besides NFS: install.sh pins mountd to port
  4049 (`nfs.server.mount.port`, and `nfs.server.mount.require_resv_port
  = 0`: the relay's port is unprivileged), and the node's services are
  `["nfs=tcp:127.0.0.1:2049", "port=tcp:127.0.0.1:4049-4049"]`. The guest
  mounts `-t nfs -o
  vers=3,proto=tcp,port=2049,mountport=4049,mountproto=tcp,nolock,…` (no
  portmapper, no lock manager). Changes are watched with FSEvents (file
  events, 10 ms latency, the same 20 ms batches and records as inotify);
  fseventsd delivers them, late when it is busy. `df` is the volume's
  file system (statfs).
- **Block volumes**: made with e2fsprogs' `mke2fs` if it is installed
  (`brew install e2fsprogs`; it is not in PATH, kwnode looks in
  `/opt/homebrew/opt/e2fsprogs/sbin`), else left blank (`unformatted=1` in
  NAME.meta), for the guest to format; a later start with mke2fs formats a
  still-blank image. Holes are punched with `F_PUNCHHOLE`, flushes are
  `F_FULLFSYNC`.
- **Memory**: `hw.memsize`; available is what is not app memory (but
  purgeable), wired or compressed. The swap store gives a discarded page's
  16 KiB host pages back only when whole (guest pages are 4 KiB).

An EXEC of `/usr/bin/true` from the SDK on loopback (M4 Pro under load,
2026-12-08): 8.1 ms with pipes, 10.5 ms with a pty (the `--ctty` exec);
`sandbox-exec` alone costs about 7 ms of it.

### Apps and simulators

With `display = "unix:PATH"` (OFFER bit 12) a tab sees the Mac's apps
and simulators as windows of its own desktop: DISPLAY streams (DISPLAY.md)
relayed to kwdisplay (`macos/kwdisplay`, Swift), a background app in the
same GUI session that holds the Screen Recording and Accessibility grants.
Per tab session it makes a virtual display (CGVirtualDisplay) the tab's
size and scale, captures it whole with ScreenCaptureKit (only the
session's apps and the menu bar: other regular apps' windows, which macOS
may move there, are left out of the pixels and of WINDOWS), encodes it
with VideoToolbox (HEVC or H.264, real time, no reordering) and sends the
window rectangles; the page (`web/src/macapps.ts`) shows each window as a
crop of that one picture, lossless PNG tiles over still regions, and keeps
the layout the Mac's. Each window's outline is measured (captured alone,
without its shadow): a rounded rectangle's radius, or for any other shape
(a popover, Simulator's device) an alpha mask; the page clips the window
to it and casts its own shadow along it, with no frame of its own, so a
Mac window looks drawn by the tab and the display's black never shows.
Title-bar accessories macOS draws as windows of their own (inside a bigger
window of the app) are not listed: their pixels are in that window's.
Input (`--pointer`): `pid` posts events to the owning process (the Mac's
cursor stays put; some apps ignore such events, Simulator's device among
them), `hid` posts them as the Mac's own input (every app as with a real
mouse, Simulator's touches included; one pointer for the Mac, so one
session drives it at a time), install.sh's choice for a node Mac. Keys go
as physical positions (the Mac's layout decides the character), composed
text as text. Apps launch onto the session's display; a session outlives
its tab by `--grace` (300 s), so a reload finds its apps. A simulator is
Xcode's Simulator opening the device (SIM_OPEN; SIMS lists `xcrun simctl`'s
devices): its device-shaped window, bezel, buttons and controls are
Simulator's own and arrive as any app's. Media go
over WebTransport when the tab can reach UDP 7444 (`macos/kwwt`: video and
tiles on a unidirectional stream each, audio as datagrams), else over the
DISPLAY stream. Not done: the tab's microphone and camera into the Mac
(they need a CoreAudio HAL plug-in and a camera extension) and file drops.
In the page a Mac is one of the Machines (`web/src/machines.ts`): its
applications and simulators are in the menus (search, All Applications,
pinnable, "TextEdit on studio") and its window's Apps tab, read without a
session (APPS_GET and SIMS_GET before HELLO); the session starts at the
first one opened and ends a minute after its last window closed, and each
Mac's new windows cascade from a spot of their own.
`sudo node/macos/install.sh` installs it (after `macos/kwdisplay/build.sh`);
`node node/macos/kwdisplay/test/client.mjs --sim` tests it on its socket,
`test/relay.mjs URL` through kwnode.

Measured on an M4 Pro under load (2026-12-08; kwdisplay's own counters,
capture to record written):

| Display | Codec | Encode (median/p95) | Captured to written | Frames |
| --- | --- | --- | --- | --- |
| 1280x800 pt at 1x | H.264 | 3.4 / 8.0 ms | 1.6-5.1 / 12-19 ms | 32-51 fps with TextEdit typing |
| 1280x800 pt at 2x (2560x1600) | HEVC | 11.0 / 15.1 ms | 12.2 / 25.7 ms | 34 fps |
| 884x1136 pt at 2x (1768x2272) | HEVC | 10.8 / 14.8 ms | | 39-47 fps |

The page in Chromium on the same Mac, over WebTransport: 1520 frames
decoded in hardware without an error, TextEdit typed into from the
browser's keyboard, TextEdit's outline measured as a 15.4-point radius
and Simulator's iPhone 17 Pro window as a mask (no black at any corner),
the device tapped into Settings and Simulator's Home button pressed
(`--pointer hid`; with `pid` Simulator's device takes no touch).
kwwt alone (`macos/kwwt/README.md`): a 100 KB record 0.7 ms on loopback,
2.7-3.2 ms over the tailnet. VideoToolbox refuses
PrioritizeEncodingSpeedOverQuality here, and HEVC at 2x takes 11 ms a
frame: 120 fps at 2x needs a smaller encode or H.264.

## The head

kwhead ([head/README.md](head/README.md)) is the machine's control plane,
a daemon on a server (ipseity, `ws://100.93.67.108:7445`, `wss://` on
7446): it keeps the nodes of its `kwhead.toml` (their liveness and what
they have free) and the programs it runs on them, by global ids, holding
their EXEC streams so they outlive the tab or guest that started them. With
createKernel's `head` (the CLI's `--head URL`) the guest's nodes come from
the head and its `kwrun` goes through it: `kwrun --detach CMD` prints an
id, `kwrun --ps` lists the head's programs, `kwrun --attach ID` shows one's
output (the last 1 MiB kept, then live) and its exit status.

The head places what runs without `--on` (head/README.md, Placement):
nodes that lack the command, its architecture, a GPU asked with `--gpu`
or a label asked with `--label` are left out, and the others are scored
by their idle CPUs and free memory (a probe program on each node measures
them every 2 s), whether they reach `/kw` over NFS (`--io` weighs it
more), whether they have a GPU that the program would keep busy, and the
round trip; `kwrun --why` shows the scores. An aarch64 program that no
node runs runs in the guest. `kwrun --restart on-failure|always` makes
the head start a program again when it ends, with backoff, on another
node if its node is gone; `kwrun --ps` shows restarts and uptime, and
`kwtop` the nodes' load, memory, GPU and traffic and the programs, live.
For Docker, `docker --context "$(kwrun --place --gpu)" run …` picks the
node's context by the same placement.

Programs started at once spread: a start reserves the cores it asked on its
node for 4 s, until the node's probe shows them busy. The registry survives
the head: it is written atomically (fsync, rename), and a file the head
cannot read is kept aside rather than stopping it. `pnpm test:head` tests
the head (stand-in nodes; two real kwnodes when run as root next to a
kwnode build).

## Docker

`docker` in the guest runs containers on a node with that node's Docker
Engine: the CLI runs in the guest, the daemon, the containers and their
GPU on the server, at native speed. Nothing is built for it: each node
offers its Docker socket and its ports as services, and the guest's CLI
reaches them over SERVICE streams.

```toml
# kwnode.toml, beside nfs (power-gpu) or alone (ipseity)
services = ["nfs=tcp:127.0.0.1:2049", "docker=unix:/var/run/docker.sock", "port=tcp:127.0.0.1:1024-65535"]
```

The server needs Docker Engine (`docker.io`, or Docker's `docker-ce`)
and, for `--gpus`, the NVIDIA Container Toolkit (`nvidia-ctk runtime
configure --runtime=docker`); power-gpu and ipseity run Docker 29.9 with
other containers of their own. `port=…:LO-HI` lets a guest open any
port of the range on the node's loopback as `port:PORT` (PROTOCOL.md,
Services).

Guest side (`js/core/kwnode/network.ts`): each node that offers services
gets an address in the guest's network, `10.0.2.100` for the first,
`10.0.2.101` for the next, named after the node in `/etc/hosts` (a line
ending in `# kwnode`). TCP to port 2375 there is the node's `docker`,
TCP to any other port P its `port:P`. Nodes with a `docker` service are
listed in `/run/kw-docker`, and the Debian image's `docker` shim
(`guest/distro/debian/rootfs/usr/local/bin/docker`) makes a context of
each (`tcp://ADDRESS:2375`). The first such node becomes the current
context while the user has chosen none. For a remote daemon the shim
installs only `docker-cli` (once, about 15 s with apt) and runs it; the
local dockerd of the image runs only for `docker context use default`.

```sh
docker context ls                       # default, power-gpu *, ipseity
docker run --rm alpine uname -m         # x86_64, on power-gpu
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
docker run -d -p 127.0.0.1:18080:80 nginx && curl power-gpu:18080
docker context use ipseity              # or docker --context ipseity …, DOCKER_HOST
```

- **Lifetime**: a container run attached (`docker run` without `-d`)
  ends with the guest: the shim labels it `kw.lease=ID` with the guest's
  lease on that node (`/run/kw-docker-lease/NAME`, kept current by the
  host), and the node removes it when that lease ends (the tab closed,
  the guest killed), as its client is gone (`src/docker.zig`; at start,
  the node removes those of a run before). Docker alone keeps a
  container whose client was killed. A container run with `-d` stays, as
  a service does.
- **Ports**: a published port is reached at `NODE:PORT` in the guest
  (kwnode connects to it on the node's loopback). Publish on
  `127.0.0.1:` as above: a plain `-p 18080:80` also opens the port on the
  server's public addresses. A port without a listener resets the
  connection. Port 2375 at a node's address is always its Docker API.
- **Volumes**: `/kw` is at the same path on every node and in the guest,
  so `-v /kw/home/root:/w` mounts the same directory wherever the
  container runs. On ipseity, `/kw` is an NFS mount that squashes every
  user, so container files belong to kwuser. On power-gpu, `/kw` is a
  local bind mount, so files a container makes as root stay root's: the
  guest (kwuser over NFS) can read them but not change them. Use `-u
  2900:2900` to write as kwuser.
- **GPU**: `--gpus all` on power-gpu (its RTX 4090, driver 580). Other
  nodes have none.
- **Security**: the Docker socket is root on the server. Anyone with the
  node's token can lease it and reach the socket, as with exec. The port
  range opens the node's loopback services in the range to the guest.
  That is fine for one person's machines on a tailnet, and no more: on a
  shared node, leave `docker` and `port` out of `services`.

The Alpine image has no shim: `apk add docker-cli` and `DOCKER_HOST=tcp://power-gpu:2375`.

From the Debian guest on the Mac (2026-12-07; round trips 8 ms to
power-gpu, 27 ms to ipseity; 10 runs each):

| | power-gpu | ipseity |
| --- | ---: | ---: |
| `docker run --rm alpine true`, guest | 0.84-0.90 s | 0.60-0.76 s |
| the same on the server | 0.65-0.93 s (outliers to 3.9 s) | 0.27-0.33 s |
| `docker context show` in the guest (the CLI alone) | 0.14 s | 0.15 s |
| sha256 of 4 GiB in `ubuntu:24.04`, started from the guest | 2.25 s | 14.0 s |
| the same, natively on the server | 2.35 s | 11.8-12.1 s |

A container runs as one started on the server (the same daemon; ipseity's
container sha256 is 13.5-13.9 s started there too, a busy machine). On
power-gpu, starting a container from the guest takes as long as starting it
on the server, within the server's own variation. On ipseity it adds
0.33 s: the CLI's start in the guest (0.15 s) and the API's sequential
requests, each a round trip.

## Network

The nodes' containers are one flat private network. Each node has a Docker
network `kw` with a /24 of `10.88.0.0/16`. WireGuard between the nodes'
tailnet addresses routes each node's /24 to the other nodes. A container
reaches any other container by IP, on any node, and the other container
sees the real source address (no NAT between kw networks). For the
internet, a container goes through its own node's NAT, as any Docker
container does. Programs on a node (`kwrun`) reach every container too.
The guest reaches the containers through a node's `net` service.

| Node | `kw` | Mesh address |
| --- | --- | --- |
| power-gpu | `10.88.1.0/24` | `10.88.0.1` |
| ipseity | `10.88.2.0/24` | `10.88.0.2` |

```sh
# on the node; ipseity: 2 for N
docker run -d --network kw --name web nginx:alpine          # 10.88.2.x
docker run -d --network kw --ip 10.88.2.10 nginx:alpine     # a fixed address
# on any other node, or in the guest
curl http://10.88.2.10/
```

Why not Tailscale subnet routes: the tailnet's admin console must approve
an advertised route, and this tailnet has no `autoApprovers` (2026-12-07:
`tailscale set --advertise-routes` left `PrimaryRoutes` empty). Static
routes into `tailscale0` do not help either: Tailscale drops packets for
addresses outside a peer's approved routes. The mesh is plain `wg-quick`
over the tailnet. Its UDP passes the tailnet's ACL, so it needs no admin
and no public port. Each packet is encrypted twice.

Setup on node N (power-gpu 1, ipseity 2), with Docker 29:

```sh
docker network create --subnet 10.88.N.0/24 --gateway 10.88.N.1 \
  -o com.docker.network.bridge.name=kw0 \
  -o com.docker.network.bridge.gateway_mode_ipv4=nat-unprotected kw
apt install wireguard-tools
umask 077; wg genkey > /etc/wireguard/kwmesh.key; wg pubkey < /etc/wireguard/kwmesh.key
echo 'ACTION=="add", SUBSYSTEM=="net", KERNEL=="tailscale0", ATTR{tx_queue_len}="4000"' > /etc/udev/rules.d/90-kwmesh.rules
# /etc/wireguard/kwmesh.conf as below, then
systemctl enable --now wg-quick@kwmesh
```

```ini
# /etc/wireguard/kwmesh.conf on power-gpu (N = 1)
[Interface]
Address = 10.88.0.1/32
ListenPort = 51888
MTU = 1220
PostUp = wg set %i private-key /etc/wireguard/kwmesh.key
PostUp = ip link set tailscale0 txqueuelen 4000
PostUp = ip route add unreachable 10.88.0.0/16
PostUp = iptables -I OUTPUT -o %i -m cgroup --path system.slice/tailscaled.service -j DROP
PostUp = iptables -t nat -I POSTROUTING -s 10.88.0.0/16 -d 10.88.0.0/16 -j RETURN
PostUp = iptables -t mangle -A FORWARD -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
PostDown = ip route del unreachable 10.88.0.0/16
PostDown = iptables -D OUTPUT -o %i -m cgroup --path system.slice/tailscaled.service -j DROP
PostDown = iptables -t nat -D POSTROUTING -s 10.88.0.0/16 -d 10.88.0.0/16 -j RETURN
PostDown = iptables -t mangle -D FORWARD -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu

[Peer]
# ipseity; one [Peer] per other node
PublicKey = <its kwmesh.key's public key>
Endpoint = 100.93.67.108:51888
AllowedIPs = 10.88.0.2/32, 10.88.2.0/24
```

What each setting does:

- `nat-unprotected`: in Docker's default `nat` mode, other hosts cannot
  reach a container's unpublished ports by routing. This mode removes
  that block and keeps the NAT for the internet. The existing networks
  and containers of the node do not change.
- The `RETURN` rule comes before Docker's masquerade. It keeps the source
  address of traffic between kw networks.
- The `OUTPUT` drop keeps Tailscale out of the mesh it carries.
  tailscaled offers the other nodes this node's kw bridge address
  (10.88.N.1) as one of its own, and from them it is reachable through
  `kwmesh`: every 69 s Tailscale tried it, found it working, and sent the
  link through itself for 6.2 s, until it gave the address up (2026-12-07,
  ipseity to power-gpu: 6.2 s with no packet every 69 s, `/kw` stalled 7 s;
  with the rule, none in 160 s).
- The `unreachable` route makes an address outside every node's /24 fail
  at once. Without it, the packet leaves by the default route and times
  out.
- `MTU = 1220`: the MTU of `tailscale0` (1280) less WireGuard's 60 bytes.
  The MSS clamp fits forwarded TCP to it.
- `txqueuelen 4000`: the mesh sends bursts, and they overflowed the
  500-packet queue of `tailscale0`: about 1000 drops (and as many TCP
  retransmits) in a 5 s iperf3 run, and a third of the throughput. The
  udev rule sets the queue again when tailscaled makes a new
  `tailscale0`.

A new node needs a free /24, a `[Peer]` for it on each other node, and
the other nodes as its own peers.

- **Names**: Docker's DNS resolves container names on the same node
  only. Across nodes, use addresses (`--ip` to fix them).
- **Ports**: no route to `10.88.0.0/16` reaches other tailnet devices,
  because such routes need the admin's approval. For the user's devices,
  publish on the node's tailnet address: `-p 100.93.67.108:8080:80` is
  then `http://ipseity:8080` from any device on the tailnet, and nowhere
  else. For the guest's `NODE:PORT` (Docker, above), publish on
  `127.0.0.1:`. Both may be given. The guest reaches any container at its
  own address, without publishing.

Guest side: a node with `net=tcp:10.88.0.0/16:1-65535` in `services`
accepts SERVICE streams `net:IP:PORT` to any address of that network
(PROTOCOL.md, Services). The SDK (`js/core/kwnode/network.ts`) serves
`10.88.0.0/16` in the guest's network (`NetStack.serve()` with a network)
from the first node that offers services. Each guest TCP connection to
that network becomes one such stream, and the log says
`[host] kw network: 10.88.0.0/16 (TCP) through kwnode NAME`. Only TCP
goes this way: ping and UDP to the network do not work. Give the nearest
node first (`--node`, or the head's order): the guest reaches the other
nodes' containers through it and the mesh. Every node should have the
same `net` service: a node without it resets every connection.

The guest uses the node's stream, not Tailscale in the guest (`net.tailscale`
with `acceptRoutes`), for three reasons: the routes would need the same
approval; a tab has no UDP, so every packet would go through a DERP relay;
and the guest would need an auth key. The stream rides the connection the
guest already has, with its token.

If an address of a node's /24 has no container, a connect to it fails
after about 3 s (the ARP timeout). kwnode makes a SERVICE stream's
connection on the session's reader, so in those 3 s that guest's other
streams and remote CPUs on the node wait too.

Measured 2026-12-07: power-gpu and ipseity are 21 ms apart on the
tailnet (a direct IPv6 path); the Mac is on power-gpu's LAN (6 ms to its
node) and 23 ms from ipseity. iperf3 ran 5 s, several runs; one run each
way fell to 5-130 Mbit/s on both paths and is left out.

| | Tailnet | kw |
| --- | ---: | ---: |
| ping, power-gpu to ipseity, node to node | 20.7 ms | 21.2 ms (mesh addresses) |
| ping, container to container (both ways) | | 21.2-21.5 ms |
| iperf3 power-gpu to ipseity, node to node | 565-704 Mbit/s | 659-680 Mbit/s |
| the same, container to container | | 588-660 Mbit/s |
| iperf3 ipseity to power-gpu, node to node | 814-837 Mbit/s | 471-496 Mbit/s |
| the same, container to container | | 490-496 Mbit/s |

From ipseity, the mesh reaches about 60% of the tailnet. The likely cause
is the second encryption on ipseity, a busy machine. From the Debian
guest on the Mac (`curl`, 5 runs):

| | Connect | Request |
| --- | ---: | ---: |
| ipseity's container, through power-gpu's node | 28-43 ms | 58-76 ms |
| ipseity's container, through ipseity's node | 24-33 ms | 52-71 ms |
| power-gpu's container, through power-gpu's node | 8-11 ms | 16-26 ms |
| power-gpu's container, through ipseity's node | 46-50 ms | 92-103 ms |
| ipseity's port published on `127.0.0.1`, `ipseity:18090` | 25-28 ms | 48-54 ms |
| the Mac itself (no guest), ipseity's port published on its tailnet address | 25-31 ms | 49-54 ms |

A 64 MiB download into the guest: 37 MB/s from ipseity's container and
52 MB/s from power-gpu's (both through power-gpu's node; the guest's own
network stack sets the rate). A port with no listener is refused in one
round trip (43 ms). An address outside every /24 is refused at once
(7 ms). A missing container's address is refused after 3.1 s.

## Traffic

STATS (PROTOCOL.md) gives a lease's frames by type and each core's RUNs,
execution time, pages and events. The SDK counts its own frames per
connection (`KwNode.traffic()`), and each remote CPU its RUNs, the events
that ended them, and the time preparing RUNs and waiting for EVENTs.
`vm.nodeStats()` (createKernel's `nodeStats` keeps it through the exit) puts
both together, and the CLI's `--node-stats` prints it at exit.
`node bench/traffic.mjs URL [--json]` runs syscall, fork-exec, pipeline,
compute, memory and swap workloads on the node's CPU and splits each one's
time into host prep, node execution, network plus node, and the rest.

## Executors

`executor = "native"` (the default, but on macOS) runs each remote core
on the native kwemu, without a JIT. `executor = "wasmtime"` (a kwnode built with
`-Dwasmtime=DIR`, Wasmtime linked statically; OFFER bit 3 instead of bit
2) runs it on kwemu's wasm build with its JIT (`src/exec_wasm.zig`,
embedded) in a Wasmtime store of its own. exec.zig keeps the shadow page
tables, write tracking and write-back natively, on bytes in the store's
memory, which the node maps itself so that it never moves. A store frees
compiled modules only when it is deleted (about 35 KiB each), so after
2048 of them the core moves to a new store on the same memory. Spectre
bounds-check hardening stays on: several leases share the process.
Switches for measurements: `KWNODE_JIT=0`, `KWNODE_JIT_EAGER=1`,
`KWNODE_JIT_RECYCLE=N`, `KWNODE_WASMTIME_OPT=0`.

`executor = "hvf"` (the default on a Mac with Apple silicon; OFFER bit 11)
runs the guest's user code on the CPU itself, at EL0 of a
Hypervisor.framework vCPU (`src/exec_hvf.zig`), with RUN and EVENT as
they are. The process's one VM maps each core's frames at an IPA range of
their own, and exec.zig builds the core's tables in the architecture's
format there (4 KiB granule, 48-bit user addresses, TBI0 as Linux has it):
a writable page is mapped read-only with a software bit until its first
write, which faults to the core (the D bit's job in kwemu's tables).
EL1 is kwnode's and holds no state: a stub page mapped through TTBR1
(the upper half, out of every user address) has the vector table, each
entry an `hvc` to kwnode with ESR_EL1, FAR_EL1 and ELR_EL1 as the
exception left them, and the entries kwnode enters user code through
(CLREX, then ERET; first TLBI VMALLE1 after the tables changed, or TLBI
VALE1 for the one page a write made writable). A quantum ends with the
virtual timer, INTERRUPT with hv_vcpus_exit. What kwemu decides, the core
decides alike: the ID registers, MIDR, MPIDR, CNTFRQ_EL0 and CNTVCT_EL0
trap and read as kwemu's (`src/a64/branch.zig`: kwemu's features, a
nominal 1 GHz counter that here counts this core's nanoseconds, which is
also the EVENT's retired count); WFI and WFE are NOPs; PAC hints are NOPs
and BTI is off; SVE and SME trap (ILLEGAL); unaligned data is allowed.
What the CPU decides: an instruction kwemu lacks but the CPU has runs
(features a program uses are those AT_HWCAP reports, so only a probe that
catches SIGILL sees the difference), a store-exclusive outside the marked
granule may succeed (atomictest's s4), and code written in memory runs
only after the architecture's cache maintenance (DC CVAU, DSB, IC IVAU,
DSB, ISB: CTR_EL0 is the CPU's, IDC 1 and DIC 0 on an M4); kwnode
invalidates the instruction cache itself for the pages it installs. The
binary needs the `com.apple.security.hypervisor` entitlement: `zig build`
signs it (ad hoc, `node/macos/kwnode.entitlements`); without it kwnode
names the error and `executor = "native"`. Zig 0.16's compiler-rt
`__clear_cache` omits the DSB after IC IVAU, so the test guests use their
own sequence.

## Measurements

Container, i7-12700K (20 threads), 24 GiB, RTX 4090, loopback (2026-12-03).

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
compressed 30x with zstd -1 (text). With packed swap I/O (2026-12-05): the
sort took 181-253 s against 250-283 s on a 23 ms link and stayed about
500 s on a 50 ms internet link (latency-bound); 256 KiB requests moved
1.4-2.4x faster.

- kwtest (`--initrd base-test`) on a remote CPU, on both remote CPUs, and
  on a local and a remote CPU together: 0 failures. The A64 test guests and
  a fork/exec/pipe shell workload: identical outputs.
- Swap: a 400 MiB program in a 222 MiB guest, verified page by page: 2.3 s
  on a local CPU, 24-54 s on a remote one (each reclaimed page the node
  holds costs an interrupt and a round trip); about 280,000 pages out and
  625,000 in over three runs. Reclaim now flushes once per batch (kernel
  smp.md); over a 23 ms link (2026-12-06) a remote task larger than the
  guest swaps in about 20 pages a second, two round trips each (the read
  from the node's swap, then the page to the node's core).
- GPU: in the Debian guest, `vulkaninfo` and the 11 programs of
  `test/vk/guest` (`vk/icd/build.sh`) pass on the node's RTX 4090
  (WebGPU adapter "nvidia lovelace"); `glmark2-es2 --off-screen` build:
  849, GL_RENDERER "virgl (NVIDIA GeForce RTX 4090/PCIe/SSE2)".

The harness (`kwemu-harness --remote`), 2-core VM, before the kernel path
(2026-12-03): sieve+fib 205 ms local, 192 ms remote, 556 ms at 40 ms;
zero-page readahead took sieve at 40 ms from 10.9 s and 502 round trips to
0.56 s and 16. A syscall round trip there: 284 us with a thread per RUN,
14.9 us with the core's executor thread.

Executors, guest MIPS (an earlier `bench/executors.mjs`, which printed
MIPS; it prints wall times now; medians of 3, the 2-core VM):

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
522 on fp). A kwnode core on loopback (2026-12-05, `bench/executors.mjs`):
the Wasmtime executor 1.2-2.9x the native one (sha 890 against 310 MIPS,
fp 197 against 91). Over a link round trips dominate: awk 5M iterations
at 22 ms took 14.6 s against 17.2 s (8.9 s against 11.0 s in kwemu).
Cranelift compiles at about 1.2 ms per KiB of module (V8: 30-50 us);
Spectre bounds-check hardening off would give +18-49%.

The hvf executor against kwemu, wall ms with each harness's start (5-8
ms), medians of 3 (`node node/bench/executors.mjs`, M4 Pro, 2026-12-08;
every output the same):

| benchmark | native kwemu | V8 JIT | kwnode native | kwnode hvf |
| --- | ---: | ---: | ---: | ---: |
| sieve+fib | 109 | 52 | 113 | 22 |
| mem | 74 | 32 | 110 | 61 |
| fib | 36 | 15 | 40 | 8 |
| fp | 438 | 199 | 435 | 15 |
| sha | 203 | 51 | 205 | 20 |
| interp | 318 | 61 | 308 | 12 |

Compute runs 26-29x the kwnode native executor once the start is paid
(fp, interp); mem is page installs over loopback (round trips), not
instructions. In a booted Debian guest (`bench/remote.sh` on loopback,
one core, 2026-12-08), the awk loop took 27 ms on an hvf core, 276-282 ms
on a native one and 173 ms on the tab's own CPU; 2000 one-byte dd copies
(4000 syscalls) took 136-160 ms on both executors (16 ms locally): a
syscall is a round trip to the tab's kernel whatever runs the user code;
the pipeline check was 20 of 20 on each.

The node's own costs (2026-12-06, ipseity: 8 x86-64 cores, shared with
other work, loopback, `bench/frames.mjs --pid`, raw TCP): a RUN/EVENT
round trip of a one-instruction guest costs the node about 27 us of CPU,
5 us of it user time (the rest is the kernel's: loopback TCP, two thread
wake-ups); a page written in the run adds about 1 us (its XOR encoding
about 0.3 us). A 256 KiB swap request: 100-130 us for BLK_WRITE,
BLK_READ and BLK_WRITEZ (240 us writing fresh pages), 2.7 ms for
BLK_READZ (deflate on the node, about 90 MiB/s per connection). Over
WebSocket the same within 30 us; the clients (Node) set the throughput.
On 2026-12-07 (same machine, load average 11): a STATS round trip costs
about 25 us of node CPU; through a SERVICE stream to an echo server
(`--echo`), 64-byte round trips about 37-50 us and 64 KiB chunks about
85-105 us each (450-520 MiB/s), the same as before the relay's write
queue within the noise.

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
