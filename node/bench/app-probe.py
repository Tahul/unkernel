# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# node/bench/app.mjs --probe runs this under kwapp: a window that shows, as
# it draws, the wall clock in milliseconds (42 bits, the least significant
# first, a 32-pixel square each along the top: white 1, black 0) and a
# 128-pixel square at (0, 64) that turns white or black at each key press.
import time

from Xlib import X, display

d = display.Display()
s = d.screen()
w = s.root.create_window(0, 0, s.width_in_pixels, s.height_in_pixels, 0, s.root_depth,
                         background_pixel=s.black_pixel, event_mask=X.KeyPressMask | X.StructureNotifyMask)
w.map()
while d.next_event().type != X.MapNotify:
    pass
w.set_input_focus(X.RevertToParent, X.CurrentTime)
gc = [w.create_gc(foreground=s.black_pixel), w.create_gc(foreground=s.white_pixel)]
toggle = 0
while True:
    while d.pending_events():
        if d.next_event().type == X.KeyPress:
            toggle ^= 1
    t = int(time.time() * 1000)
    for i in range(42):
        w.fill_rectangle(gc[t >> i & 1], i * 32, 0, 32, 32)
    w.fill_rectangle(gc[toggle], 0, 64, 128, 128)
    d.sync()
    time.sleep(0.001)
