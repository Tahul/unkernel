#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# kwapp's stream on stdin (node/README.md, Native GPU apps: records `u32
# length, u8 type, payload`; H.264) decoded by ffmpeg, the middle column of
# each frame checked: a frame where two of tear.c's colours (red, green,
# blue) each cover 5% of it tore. Prints the frames decoded and torn.
#
#   kwapp --size 3840x2160 -- ./tear 3840 2160 30 | python3 tear-check.py
import base64
import json
import os
import struct
import subprocess
import sys
import tempfile

CONFIG, FRAME = 1, 2


def annexb(units):
    return b"".join(b"\0\0\0\1" + u for u in units)


def avcc_units(cfg):
    """The SPS and PPS of an avcC record."""
    units, p = [], 6
    for count in (cfg[5] & 31, None):
        if count is None:
            count, p = cfg[p], p + 1
        for _ in range(count):
            n = int.from_bytes(cfg[p:p + 2], "big")
            units.append(cfg[p + 2:p + 2 + n])
            p += 2 + n
    return units


def frame_units(data):
    """The NAL units of an access unit, each with a 4-byte length."""
    units, q = [], 0
    while q < len(data):
        n = int.from_bytes(data[q:q + 4], "big")
        units.append(data[q + 4:q + 4 + n])
        q += 4 + n
    return units


def main():
    src = sys.stdin.buffer
    col = os.path.join(tempfile.mkdtemp(prefix="tear-"), "column.raw")
    dec, h = None, 0
    while True:
        head = src.read(5)
        if len(head) < 5:
            break
        n, kind = struct.unpack("<IB", head)
        payload = src.read(n - 1)
        if kind == CONFIG and not dec:
            c = json.loads(payload)
            h = c["height"]
            dec = subprocess.Popen(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "h264", "-i", "pipe:0",
                                    "-vf", f"format=rgb24,crop=1:{h}:{c['width'] // 2}:0", "-f", "rawvideo", "-pix_fmt", "rgb24",
                                    "-y", col], stdin=subprocess.PIPE)
            dec.stdin.write(annexb(avcc_units(base64.b64decode(c["description"]))))
        elif kind == FRAME and dec:
            dec.stdin.write(annexb(frame_units(payload[9:])))
    if not dec:
        sys.exit("tear-check: no CONFIG record")
    dec.stdin.close()
    dec.wait()
    with open(col, "rb") as f:
        d = f.read()
    os.unlink(col)
    size = h * 3
    frames, torn = len(d) // size, 0
    for i in range(frames):
        column = d[i * size:(i + 1) * size]
        seen = [0, 0, 0]
        for j in range(0, size, 3):
            px = column[j:j + 3]
            seen[max(range(3), key=lambda k: px[k])] += 1
        torn += sum(s > h // 20 for s in seen) > 1
    print(f"{frames} frames decoded, {torn} torn")


if __name__ == "__main__":
    main()
