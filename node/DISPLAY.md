<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# DISPLAY streams: macOS apps and simulators

A DISPLAY stream (OPEN kind 8, OFFER bit 12; PROTOCOL.md) is one tab's
session with a macOS node's display helper, kwdisplay
(`node/macos/kwdisplay`), which runs in the node user's GUI session. kwnode
relays the stream byte for byte to its `display = "unix:PATH"` socket
(README.md, macOS nodes); it reads none of it. This file is the protocol
between the tab (`js/core/kwnode/display.ts`) and kwdisplay.

## Records

Both directions carry records: `u32 length` (the type and the payload),
`u8 type`, the payload. Integers and floats are little-endian; JSON is
UTF-8. A side ignores a record type it does not know. Types 0x01-0x3f go
from the tab to kwdisplay, 0x40-0x7f the other way.

## The session

A stream whose first records are APPS_GET or SIMS_GET gets APPS or SIMS
without a session (no display is made): the tab's menus list a Mac's apps
that way. A HELLO after them starts a session as usual.

- **One virtual display per session** (CGVirtualDisplay): HELLO's
  `width` x `height` points at `scale` (1 or 2), refreshed up to `fps`
  Hz, placed to the right of the Mac's other displays, no wallpaper (black)
  and no Dock on it. The Mac's own screen and other sessions' displays are
  untouched.
- **Coherence**: kwdisplay encodes the whole display as one video stream
  (stream 0). WINDOWS says where each window is on it (points), its kind
  and its order; the tab shows each window as a window of its own, its
  picture cropped from stream 0 (scale it to pixels with the display's
  `scale`), and keeps the layout the Mac's: moving, resizing, raising or
  closing a window in the tab sends WINDOW_OP, and the Mac's next WINDOWS
  is the truth. Menus, popovers, sheets and tooltips are windows like
  any other (their `kind` says what they are), so the tab shows them where
  the Mac put them, above their parent.
- **Identity**: HELLO's `session` is an id the tab keeps (a reload keeps
  it). A stream naming a session whose stream ended within `grace`
  seconds (WELCOME; default 300) resumes it: the same display, the same
  apps. A session with no stream past its grace ends: its apps are told
  to quit (and killed 10 s later), its display goes.
- **Apps belong to sessions**: an app LAUNCHed in a session opens its
  windows on that session's display. An app already running (in another
  session, or the Mac's own) is not moved: LAUNCHED says `error: "running
  elsewhere"`, and the tab may LAUNCH with `join: true` to move its
  windows to this display.

## Tab to kwdisplay

| Type | Name | Payload |
| --- | --- | --- |
| 0x01 | HELLO | JSON `{version: 1, session, width, height, scale, fps, codecs: ["hevc", "h264"], lossless, audio, webtransport, cascade?}` (`cascade`: `[x, y]` points, where the session's new windows start cascading; default `[20, 12]`): the first record (but for APPS_GET and SIMS_GET, The session) |
| 0x02 | PING | `f64 sent` (the tab's wall clock, ms) |
| 0x03 | LAUNCH | JSON `{id, app, args?, urls?, join?}`: `app` a bundle id or an `.app` path; `id` the tab's, echoed by LAUNCHED |
| 0x04 | APPS_GET | none: answered by APPS |
| 0x05 | WINDOW_OP | `u32 window, u8 op`: 1 raise and focus, 2 close (its close button), 3 minimize, 4 move and resize (then `f32 x, y, w, h`, points; w = h = 0 moves only), 5 zoom, 6 unminimize |
| 0x06 | INPUT | events (Input, below) |
| 0x07 | CLIPBOARD | JSON `{items: [{type, data}]}`: the tab's clipboard became this (`text/plain`, `text/html` as text; `image/png` in base64) |
| 0x08 | QUIT_APP | `u32 pid`: asks the app to quit |
| 0x09 | KEYFRAME | `u32 stream`: the next frame of that stream is a key frame (the tab's decoder was reset or lost a frame) |
| 0x0a | DISPLAY_SET | JSON `{width?, height?, scale?, fps?, bitrate?}`: the tab resized; WELCOME's `display` comes again |
| 0x0b | SIMS_GET | none: answered by SIMS |
| 0x0c | SIM_OPEN | JSON `{id, udid}`: opens the simulated device in Xcode's Simulator on the session's display, booting it; answered by LAUNCHED (Simulator's pid) |
| 0x0f | DROP | JSON `{x, y, paths}`: drops files (paths on the node, e.g. in a volume) at display point x, y |
| 0x10 | AUDIO_IN | `f64 captured`, one Opus packet (48 kHz, mono, 20 ms): the tab's microphone, the Mac's input device `kwdisplay microphone` |
| 0x11 | CAMERA_IN | `u8 key, f64 captured`, one H.264 access unit (Annex B): the tab's camera, the Mac's camera `kwdisplay camera` |

## kwdisplay to tab

| Type | Name | Payload |
| --- | --- | --- |
| 0x40 | WELCOME | JSON `{version: 1, session, resumed, grace, display: {id, width, height, scale, fps}, features, webtransport?}`: after HELLO and DISPLAY_SET |
| 0x41 | PONG | `f64 sent, f64 now` (now: the Mac's wall clock, ms) |
| 0x42 | VIDEO_CONFIG | JSON `{stream, codec, codedWidth, codedHeight, description}`: a VideoDecoder configuration (`description` the hvcC or avcC in base64); before a stream's first frame and when it changes |
| 0x43 | VIDEO_FRAME | `u32 stream, u8 flags` (bit 0 key), `f64 captured` (wall clock, ms), `u16 n`, n x `u16 x, y, w, h` (the rectangles that changed, pixels; n = 0: all), one access unit (length-prefixed NAL units, as the description says) |
| 0x44 | TILE | `u32 stream, u16 x, y, w, h` (pixels), `u8 format` (1 PNG), the picture: the exact pixels of a region that stopped changing, drawn over the stream until a VIDEO_FRAME's rectangle touches it |
| 0x45 | WINDOWS | JSON `[{id, pid, app, bundle, title, x, y, w, h, kind, parent?, focused, minimized, radius?, shape?}]`, front to back, every window of the display: each time one changes. `kind`: normal, panel, sheet, menu, popover, tooltip, menubar, modal. The window's outline, once measured: `radius` (points) when it is a rectangle with rounded corners, else `shape`, the serial of its SHAPE; neither: not measured yet (draw it square) |
| 0x46 | APPS | JSON `[{name, bundle, path, icon, running}]`: `icon` a 64x64-point PNG at 2x in base64 |
| 0x47 | LAUNCHED | JSON `{id, pid, bundle}` or `{id, error}` |
| 0x48 | APP_EXIT | JSON `{pid, bundle}` |
| 0x49 | CURSOR | `u8 shown`; when shown, `u16 hot_x, hot_y` (points), `u8 scale`, a PNG: the pointer's shape (the tab draws the pointer itself, where its own is) |
| 0x4a | CLIPBOARD | JSON as the tab's: the Mac's pasteboard changed |
| 0x4b | AUDIO | `u32 stream, f64 captured`, one Opus packet (48 kHz, stereo, 10 ms): the session's apps' sound mixed (stream 0) |
| 0x4c | SIMS | JSON `[{udid, name, runtime, family, state}]`: the simulated devices Xcode has |
| 0x4f | SHAPE | `u32 window, u32 serial`, a PNG: the window's outline as an alpha mask (opaque inside), at its size in pixels; WINDOWS names the serial it goes with |
| 0x4e | ERROR | JSON `{message}`: a request that failed (the session goes on) |

`features` names what this kwdisplay does of: `apps`, `sims`,
`clipboard`, `audio`, `drop`, `microphone`, `camera`, `lossless`,
`webtransport`. A record of a feature it lacks gets ERROR.

## Input

INPUT is a run of events, each `u8 kind` then its fields; points are the
display's, the target the app whose window is under the point (pointer
events) or the focused one (keys, text).

| Kind | Event | Fields |
| --- | --- | --- |
| 1 | move | `f32 x, y`, `u8 buttons` (bit 0 left, 1 right, 2 middle held: a drag) |
| 2 | button | `u8 button` (0 left, 1 right, 2 middle), `u8 down, u8 clicks, f32 x, y` |
| 3 | scroll | `f32 dx, dy` (points, precise), `u8 phase` (0 none, 1 began, 2 changed, 3 ended, 4 momentum, 5 momentum ended), `f32 x, y` |
| 4 | key | `u16 usage` (USB HID keyboard page 0x07), `u8 down`, `u16 modifiers` (bit 0 shift, 1 control, 2 option, 3 command, 4 caps lock, 5 fn) |
| 5 | text | `u16 n`, n bytes of UTF-8: composed text (an input method's), typed as is |
| 6 | gesture | `u8 type` (1 magnify, 2 rotate, 3 smart zoom), `u8 phase, f32 amount, f32 x, y` |
| 7 | modifiers | `u16 modifiers`: a modifier key alone changed |

## WebTransport

When WELCOME has `webtransport: {port, path, token, certificateHashes}`
and the tab can, it opens `https://HOST:PORT/PATH` (HOST the node's
address it reached kwnode at) with those `serverCertificateHashes`
(SHA-256 of a self-signed ECDSA P-256 certificate valid for less than 14
days, made at kwdisplay's start), opens one bidirectional stream and
writes `u16 n`, the token (n bytes). From then on:

- VIDEO_FRAME, TILE and AUDIO come on WebTransport instead of the DISPLAY
  stream: each VIDEO_FRAME and TILE on a unidirectional stream of its own
  (one record), so that a slow frame holds no later one; AUDIO as
  datagrams (one record each). A frame may arrive after a later one: the
  tab decodes in `captured` order and drops a frame older than one it
  decoded (then asks KEYFRAME).
- The tab sends INPUT records whose events are all moves as datagrams,
  and every other INPUT on the bidirectional stream (ordered).
- Everything else stays on the DISPLAY stream, which owns the session: it
  ending ends the WebTransport session.

Without WebTransport (no `webtransport`, a client without it, or a failed
connection) everything runs on the DISPLAY stream.

## Video

Stream 0 is HEVC (Main, 8-bit 4:2:0) when the tab lists `hevc`, else
H.264 (High), from VideoToolbox's hardware encoder in real time: no frame
reordering, low-latency rate control, a key frame at the start and on
KEYFRAME only. ScreenCaptureKit delivers a frame when the display changes,
so a still screen sends nothing; TILEs then make it exact (`lossless`).
Stream 0 is the only one: a simulator is Simulator's window, as any app's.

## Window outlines

The display's picture has the display's black where a window is not
(its rounded corners, a popover's arrow, a device-shaped Simulator
window). kwdisplay captures each window alone (ScreenCaptureKit, without
its shadow) when it appears and after its size settles, and measures its
alpha: a rounded rectangle gives `radius`, anything else a SHAPE. The tab
clips the window to it and draws its own shadow along it, so no black
shows and the window looks drawn by the tab.
