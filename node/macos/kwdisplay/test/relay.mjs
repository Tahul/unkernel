// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwdisplay through kwnode's relay with the SDK (js/core/kwnode/display.ts):
// OFFER bit 12, a DISPLAY stream, WELCOME, APPS, a frame of stream 0, a
// round trip; one JSON line of results.
//
//   node node/macos/kwdisplay/test/relay.mjs 'ws://HOST:PORT/#token=SECRET'
import { KwNode } from "../../../../js/core/kwnode.ts";
import { openDisplay } from "../../../../js/core/kwnode/display.ts";

const url = process.argv[2];
const node = await KwNode.connect(url, { client: "kwdisplay relay test" });
await node.lease({ cores: 0 });
const out = { display: node.offer.display, name: node.offer.name };
const d = await openDisplay(node, { width: 1024, height: 640, scale: 1, fps: 60, codecs: ["h264"], webtransport: false });
let frames = 0, config;
d.onVideoConfig = (c) => { if (c.stream === 0) config = c.codec; };
d.onVideoFrame = (f) => { if (f.stream === 0) frames++; };
const w = await d.ready;
out.welcome = { display: w.display, features: w.features };
out.apps = (await d.apps()).length;
for (let i = 0; i < 50 && !frames; i++) await new Promise((r) => setTimeout(r, 100));
for (let i = 0; i < 5; i++) { d.ping(); await new Promise((r) => setTimeout(r, 100)); }
Object.assign(out, { frames, config, rttMs: d.clock.rtt, transport: d.transport });
d.close();
node.close();
console.log(JSON.stringify(out));
process.exit(out.display && frames > 0 ? 0 : 1);
