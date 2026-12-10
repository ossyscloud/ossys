#!/usr/bin/env python3
"""Writes the Xcursor files of OSSys's small default theme into the directory given.

Every name the Xossys server maps to a CSS cursor (name_shapes in xossys.c) gets a file, so libXcursor finds it
and the server learns the name (XFixesSetCursorName) and shows the desktop's own pointer; the picture in each file
(a 16 by 16 square, one frame) is only what a client that asks for pixels would get. Format: Xcursor's, as
libXcursor's own documentation describes it (a header, a table of contents, one image chunk)."""
import struct, sys, os

NAMES = """left_ptr default arrow top_left_arrow X_cursor xterm text ibeam vertical-text hand1 hand2 hand pointer
pointing_hand watch wait left_ptr_watch progress question_arrow help crosshair cross tcross fleur move all-scroll
grab grabbing crossed_circle not-allowed no-drop copy alias cell context-menu zoom-in zoom-out sb_h_double_arrow
h_double_arrow ew-resize col-resize sb_v_double_arrow v_double_arrow ns-resize row-resize fd_double_arrow
nesw-resize bd_double_arrow nwse-resize top_side n-resize bottom_side s-resize left_side w-resize right_side
e-resize top_left_corner nw-resize top_right_corner ne-resize bottom_left_corner sw-resize bottom_right_corner
se-resize""".split()

SIZE = 16

def image():
    px = bytearray()
    for y in range(SIZE):
        for x in range(SIZE):
            edge = x in (0, SIZE - 1) or y in (0, SIZE - 1)
            px += struct.pack("<I", 0xFF000000 if edge else 0xFFFFFFFF)
    chunk = struct.pack("<9I", 36, 0xFFFD0002, SIZE, 1, SIZE, SIZE, SIZE // 2, SIZE // 2, 0) + bytes(px)
    toc = struct.pack("<3I", 0xFFFD0002, SIZE, 16 + 12)
    return struct.pack("<4s3I", b"Xcur", 16, 0x10000, 1) + toc + chunk

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
data = image()
for n in NAMES:
    with open(os.path.join(out, n), "wb") as f:
        f.write(data)
