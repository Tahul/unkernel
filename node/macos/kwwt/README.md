<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# kwwt

The WebTransport server kwdisplay links to carry a DISPLAY session's
VIDEO_FRAME, TILE and AUDIO records to the tab, and INPUT back, without
head-of-line blocking (node/DISPLAY.md, "WebTransport"). It is Rust
(`wtransport` 0.7 on Quinn) behind a C ABI (`include/kwwt.h`), with a Swift
wrapper (`swift/KWWebTransport.swift`, `import KWWT`). macOS 15+, Apple
Silicon.

| Path | What |
| --- | --- |
| `src/lib.rs` | the library and its C ABI |
| `include/kwwt.h`, `include/module.modulemap` | the C API (hand-written), module `CKWWT` |
| `swift/KWWebTransport.swift`, `Package.swift` | SwiftPM product `KWWT` |
| `build.sh` | `lib/libkwwt.a`, `lib/CKWWT.xcframework`, the echo example |
| `examples/echo.rs` | test server over the C ABI |
| `test/check.mjs` | headless Chrome interop and measurements |

## Protocol

The server serves one path (others get 404) with a self-signed ECDSA P-256
certificate valid 13 days, made at start; `kwwt_server_start` returns the
base64 of its SHA-256, WELCOME's `certificateHashes`. The tab opens one
bidirectional stream and writes `u16 n` and the token; `on_session` gets the
token and accepts or refuses. Then:

- `kwwt_send_uni`: one record on a unidirectional stream of its own,
  finished after it (VIDEO_FRAME, TILE).
- `kwwt_send_datagram`: one record per datagram (AUDIO);
  `kwwt_max_datagram` is the current limit (1199 to 1421 bytes as
  measured, following the path MTU).
- `on_stream_data`: one whole record from the bidirectional stream at a
  time, its `u32` length included, in order. `on_datagram`: one datagram.
- `kwwt_send_stream`: bytes on the bidirectional stream.

## Threading

Each server runs a tokio runtime with two worker threads named `kwwt`.
Callbacks run on them, possibly concurrently, also for one session (the
stream and datagram readers are separate tasks). Callbacks must return
quickly: copy the data (valid only during the call) to your own queue.
Every other function is non-blocking and may be called from any thread,
from a callback too, except `kwwt_server_stop`. That one closes everything,
reports `on_closed` for the sessions still open, and returns once no
callback can run any more (up to ~1.3 s). It must not be called from a
callback. `on_closed` comes exactly once per accepted session, last.

## Back-pressure

- **Uni streams**: `kwwt_send_uni` copies and queues. A record counts as
  pending until the tab acknowledges all of it. Past the uni limit (2 MiB
  default, `kwwt_set_uni_limit`) it returns `-EAGAIN` and queues nothing.
  The caller drops that frame and makes the next one a key frame. The
  limit bounds queueing delay at limit / path rate, so set it to about
  bitrate × the latency to tolerate. A record larger than the limit still
  goes when nothing is pending (a big key frame). Streams open in call
  order and are written concurrently, so a frame stuck behind loss holds
  no later one. Equal priorities go out in call order (`send_fairness`
  off), so frames mostly arrive in capture order. Higher priorities go
  first: VIDEO_FRAME 0, TILE -1.
- **Datagrams**: Quinn puts DATAGRAM frames ahead of stream frames in each
  packet, so audio does not wait behind video. Both still share the
  congestion window. Past 64 KiB of queued datagrams, the oldest are
  dropped.
- **Bidirectional stream**: `-EAGAIN` past 1 MiB not yet written.
- **Congestion control**: Quinn's BBR (marked experimental). It paces at
  the measured bottleneck rate instead of filling queues until loss, as
  Cubic does, so frames behind it wait less. Keep-alive 2 s, idle timeout
  10 s.

## Linking from SwiftPM

Run `./build.sh` first (Rust 1.99; `lib/` is gitignored). The module map
autolinks what the Rust library needs (Security, CoreFoundation, iconv), so
no linker flags are needed. In kwdisplay's `Package.swift`:

```swift
dependencies: [
    .package(path: "../kwwt"),
],
targets: [
    .executableTarget(
        name: "kwdisplay",
        dependencies: [.product(name: "KWWT", package: "kwwt")]
    ),
]
```

```swift
import KWWT

let wt = try KWWebTransport(port: 0, path: "/kwdisplay", handlers: .init(
    session: { id, token in sessions.bind(id, token) },     // -> Bool
    streamRecord: { id, record in queue.async { input(id, record) } },
    datagram: { id, record in queue.async { input(id, record) } },
    closed: { id, reason in queue.async { unbind(id) } }))
// WELCOME: webtransport: {port: wt.port, path: "/kwdisplay", token,
//          certificateHashes: [wt.certificateHash]}
do { try wt.sendUni(id, frameRecord) } catch KWWebTransport.Failure.wouldBlock { forceKeyFrame() }
try wt.sendDatagram(id, audioRecord)
```

## Testing

```sh
./build.sh
node test/check.mjs [--rate 120] [--size 100000] [--seconds 5] [--chrome PATH]
```

The script starts the echo server and headless Chrome. The page connects
over 127.0.0.1, and also over the tailnet address when `tailscale ip -4`
gives one. Server and page share one clock, so latency is wall clock at
arrival minus the timestamp in the record.

## Measurements (2026-12-08)

Apple M4 Pro, Chrome 158 headless, one machine. Load average was
10 to 18 from other builds; the occasional 100 to 500 ms outliers came
with the tab's own timers running late, so they were host stalls. Default
run: 120 uni records/s of 100 KB for 5 s (96 Mbit/s), 100 datagrams/s of
200 B each way, a bidi record every 100 ms. Medians and p95 of the
quietest runs:

| Path | Uni record latency | Server datagram | Datagram round trip | Bidi round trip | Loss |
| --- | --- | --- | --- | --- | --- |
| 127.0.0.1 | 0.7 / 1.1-2.5 ms | 0.2 / 0.5-0.7 ms | 0.2-0.3 / 0.7-1.3 ms | 0.2 / 0.6-1.3 ms | 0 |
| tailnet (100.x, utun) | 2.7-3.2 / 5.5-10 ms | 0.4-0.6 / 3-6 ms | 0.7-1.4 / 4-7 ms | 0.5-1.9 / 4-11 ms | 0 |

Connection setup took 9 to 40 ms. Saturated (1 MB records at 120/s,
asking 960 Mbit/s): loopback carried up to 964 Mbit/s. The tailnet
carried about 420 Mbit/s and kwwt refused the rest with `-EAGAIN`. Its
uni latency was 30 ms median at the 2 MiB limit (143 ms at 8 MiB), while
datagrams stayed at 2 ms median, with no packet loss. Sizes: the
`libkwwt.a` archive is 4.7 MB (LTO, debug info stripped). A Swift
executable linking it is 2.2 MB.
