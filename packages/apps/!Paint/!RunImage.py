#!/bin/python
"""!Paint: a picture editor, from icons to photographs.

    paint [file]

A picture of any size up to 16384 pixels either way and 33,554,432 pixels in all (8192 by 4096, say), shown at
a zoom from 1:32 to 16:1. A click on Paint's icon asks for the size of a new one; its menu, and the picture's,
have Info. Pick a colour at the right (the crossed square rubs out), then hold select and move over the picture:
at 1:1 and above a pixel is painted, below 1:1 the block of pixels one point of the screen stands for. The menu has
Save, Clear, Undo, Redo, Zoom (Fit, the zooms) and Grid; the window takes the size that suits the picture at each
zoom, and where the picture is larger than the window the scroll bars, the wheel (with Shift, across; with Ctrl it
zooms about the pointer), the arrow keys, Page Up and Page Down, Home and End move over it. Pictures are saved as PNG
or SVG files (Save has both; a name ending .svg is an SVG; SVG only for pictures of at most 262,144 pixels, as an
SVG of a rectangle for each run of a colour grows too large beyond that), which are what the desktop's sprites are:
save one as !Sprites/!myapp.png in an application and its !Boot's `filer sprites` gives the application that icon.

Why those limits: the picture is the program's own memory, four bytes to a pixel (33,554,432 pixels are 128 MiB),
and opening, saving and a Clear's undo each want about as much again, in a program of 32-bit WebAssembly (4 GiB at
most) in a browser tab. The screen shows only the part in view: a pixel surface the size of the
window, which Paint draws itself, magnified or sampled, so neither the picture's size nor the zoom costs anything
on the screen's side.

A pixel is a 32-bit word, red in its low byte, then green, blue and alpha (0: nothing there). PNGs with 8 bits to a
channel that are not interlaced are read here, exactly (and quickly when their lines use no filter or the Up filter,
as Paint's own do); other PNGs (16-bit, interlaced, or large and filtered), and JPEG, GIF and WebP files larger than
the screen draws for us in one call, are read by /usr/bin/ffmpeg (as PAM); small JPEG, GIF and WebP files and SVG
are drawn by the screen (wimp.rasterise) and its pixels taken; an SVG larger than that is drawn smaller, to fit.

Paint's windows, menus and boxes are Toolbox objects in the file Res beside this one,
made here by name with ossys.toolbox: the icon (an Iconbar, made as the file is loaded), its menu and the
picture's (Menus), Info (a ProgInfo), the save boxes (SaveAs objects, one for each kind of file) and Create
new picture (a Window: a window template's body, whose width and height are checked by the Toolbox before
OK is reported). What happens to them comes back as events named in the file ("new.ok.clicked", "save",
"zoom"...), so they may be moved, restyled or renamed without a change here.

A picture with changes not saved has "* " at the front of its title (the Toolbox's set_modified and set_title).
Paint keeps its last 100 steps, 128 MiB of them at most (a stroke from pointer down to up, or a Clear), each as the
rows it changed, the span of each and its pixels before and after, for Undo and Redo (F8, F9, Ctrl-Z, Ctrl-Shift-Z);
a picture is changed when it is not at the step it was saved (or opened, or made) at, so undoing back to it takes
the star away. Closing it then asks Discard, Cancel or Save (the DCS object "dcs"), and so does Create new picture,
saying so (the Toolbox's ask, with a message and a reason, "close" or "new", that comes back with the answer); Quit,
or the end of the session, asks once (the Quit object "quit"). Save in either saves (through the save box if the
picture has no file yet) and then goes on.
"""

import math
import os
import re
import struct
import sys
import zlib
from array import array
from itertools import groupby

import ossys
from ossys import toolbox, wimp


APP = os.path.dirname(os.path.abspath(__file__))
SIDE = 16384                    # the most pixels either way
MOST = 1 << 25                  # ...and in all (128 MiB of picture)
SVG_MOST = 1 << 18              # the most pixels saved as SVG
SMALL = 1 << 16                 # pictures of no more pixels are saved compressed in one piece, at zlib's level 9
SLOW_MOST = 1 << 18             # PNGs of more pixels whose lines use Sub, Average or Paeth go to ffmpeg, which is quicker
RASTER_MOST = 225_000           # the most pixels the screen draws for us at once (its answer must fit a call's 1 MiB)
FFMPEG = "/usr/bin/ffmpeg"
HISTORY = 100                   # the steps kept for Undo
MEMORY = 128 << 20              # ...and no more than this many bytes of them (four to a pixel before, four after); the newest is always kept
MAGS = (1, 2, 4, 8, 16)
# The zooms, as (magnified, shrunk), by the names of their entries in the Zoom menu.
ZOOMS = {"s32": (1, 32), "s16": (1, 16), "s8": (1, 8), "s4": (1, 4), "s2": (1, 2),
         "z1": (1, 1), "z2": (2, 1), "z4": (4, 1), "z8": (8, 1), "z16": (16, 1)}
ORDER = list(ZOOMS.values())
GRID_FROM = 4                   # the least zoom at which a grid is any use
VIEW = (640, 480)               # the most of the screen the picture is given to start with
STRIP = 70                      # the width of the colours, at the right
BAR = 14                        # the width of a scroll bar
WHEEL = 48                      # how far a notch of the wheel moves, in points of the screen
PALETTE = ["#000000", "#ffffff", "#888888", "#cccccc", "#dd0000", "#ff8800", "#ffdd00", "#00aa00",
           "#00aaaa", "#0044dd", "#7722cc", "#ff66aa", "#884400", "#e8c860", "#9cc8f0", None]


def word(colour):
    """A colour "#rrggbb" or "#rrggbbaa" (None: nothing) as a pixel."""
    if not colour:
        return 0
    v = int(colour[1:7], 16)
    return (v >> 16) | (v & 0xff00) | ((v & 0xff) << 16) | ((int(colour[7:9], 16) if len(colour) > 7 else 255) << 24)


def colour_of(w):
    """A pixel as a colour "#rrggbb", "#rrggbbaa" (one that shows what is behind it), or None."""
    a = w >> 24
    if not a:
        return None
    rgb = "#%02x%02x%02x" % (w & 255, (w >> 8) & 255, (w >> 16) & 255)
    return rgb if a == 255 else rgb + "%02x" % a


def over_white(w):
    """A pixel that shows what is behind it, as it shows over white."""
    a = w >> 24
    r, g, b = ((((w >> s) & 255) * a + 255 * (255 - a) + 127) // 255 for s in (0, 8, 16))
    return r | g << 8 | b << 16 | 0xff000000


BACK, WHITE, CHECK, LINES = (word(c) for c in ("#bbbbbb", "#ffffff", "#dddddd", "#999999"))
BLACK, TROUGH, SLIDER = (word(c) for c in ("#000000", "#d4d4d4", "#7c7c7c"))
INKS = [word(c) for c in PALETTE]
NOT_OPAQUE = re.compile(rb"[^\xff]+")
CLEAR_RUN = re.compile(rb"\x00+")


def blank(width, height):
    return array("I", [0]) * (width * height)


def too_large(width, height):
    return f"it is {width} by {height}, and Paint's pictures are at most {SIDE} pixels either way and {MOST:,} pixels in all"


def check_size(width, height):
    if not (1 <= width and 1 <= height):
        raise ValueError("it is damaged")
    if width > SIDE or height > SIDE or width * height > MOST:
        raise ValueError(too_large(width, height))


# ---- Files ------------------------------------------------------------------------------------------------------

MEDIA = {"png": "image/png", "svg": "image/svg+xml", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
SIGNATURE = b"\x89PNG\r\n\x1a\n"
# Bytes to a pixel for each PNG colour type: grey, RGB, palette, grey with alpha, RGBA.
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def write_png(path, px, width, height):
    """Writes the picture as a PNG: eight bits each of red, green, blue and alpha, no filter. A small one is compressed
    in one piece at zlib's level 9 (as Paint always has); a larger one a line at a time at level 6, in IDAT chunks of 1 MiB."""
    stride = width * 4
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    with memoryview(px) as words, words.cast("B") as data, open(path, "wb") as f:
        f.write(SIGNATURE + chunk(b"IHDR", header))
        if width * height <= SMALL:
            raw = b"".join(b"\x00" + data[y * stride:(y + 1) * stride] for y in range(height))
            f.write(chunk(b"IDAT", zlib.compress(raw, 9)))
        else:
            packer, out = zlib.compressobj(6), bytearray()
            for y in range(height):
                out += packer.compress(b"\x00")
                out += packer.compress(data[y * stride:(y + 1) * stride])
                if len(out) >= 1 << 20:
                    f.write(chunk(b"IDAT", bytes(out)))
                    out.clear()
            out += packer.flush()
            f.write(chunk(b"IDAT", bytes(out)))
        f.write(chunk(b"IEND", b""))


def write_svg(path, pixels):
    """Writes the picture as an SVG: a rectangle for each run of a colour along a row, made taller
    where the rows below have the same run. Drawn at its own size it gives the same pixels back."""
    wide, rects, going = len(pixels[0]), [], {}
    for y, row in enumerate(pixels + [[None] * wide]):
        runs, x = {}, 0
        for colour, run in groupby(row):
            n = len(list(run))
            if colour:
                runs[x, n, colour] = going.pop((x, n, colour), y)
            x += n
        rects += [(top, x, n, y - top, colour) for (x, n, colour), top in going.items()]
        going = runs
    with open(path, "w") as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {wide} {len(pixels)}" width="{wide}" height="{len(pixels)}" shape-rendering="crispEdges">\n')
        for y, x, w, h, colour in sorted(rects):
            clear = f' fill-opacity="{int(colour[7:], 16) / 255:.4f}"' if len(colour) > 7 else ""
            f.write(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{colour[:7]}"{clear}/>\n')
        f.write("</svg>\n")


def pixels_of(rgba):
    """Pixels from bytes of red, green, blue and alpha; one with alpha 0 is nothing (0), whatever its colour."""
    alpha = bytes(rgba[3::4])
    if 0 in alpha:
        for m in CLEAR_RUN.finditer(alpha):
            a, b = m.span()
            rgba[a * 4:b * 4] = bytes((b - a) * 4)
    px = array("I")
    px.frombytes(rgba)
    return px


class Unread(ValueError):
    """A picture file of a kind, or a size, that is not read here: ffmpeg or the screen reads it instead."""


def unfilter(raw, width, height, n):
    """Undoes PNG's filters: yields each line of the picture, of `width` pixels of n bytes."""
    stride = width * n
    above = bytes(stride)
    low7, high = int.from_bytes(b"\x7f" * stride, "little"), int.from_bytes(b"\x80" * stride, "little")
    for y in range(height):
        at = y * (stride + 1)
        kind, line = raw[at], raw[at + 1:at + 1 + stride]
        # For each byte, a is the one to the left, b the one above, and c the one above a.
        if kind == 2:  # each byte and the one above added, eight bits at a time, without carries between them
            v, u = int.from_bytes(line, "little"), int.from_bytes(above, "little")
            line = (((v & low7) + (u & low7)) ^ ((v ^ u) & high)).to_bytes(stride, "little")
        elif kind == 1:
            line = bytearray(line)
            for i in range(n, stride):
                line[i] = (line[i] + line[i - n]) & 255
        elif kind == 3:
            line = bytearray(line)
            for i in range(stride):
                line[i] = (line[i] + ((line[i - n] if i >= n else 0) + above[i]) // 2) & 255
        elif kind == 4:  # Paeth: whichever of the three is nearest to a + b - c
            line = bytearray(line)
            for i in range(stride):
                a, b, c = (line[i - n], above[i], above[i - n]) if i >= n else (0, above[i], 0)
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        elif kind:
            raise ValueError("it is damaged")
        yield line
        above = line


def read_png(data, slow=False):
    """Reads a PNG with eight bits to a channel, not interlaced: (width, height, pixels). Others, and (unless `slow`)
    large ones whose lines use the filters that must be undone a byte at a time, raise Unread."""
    if not data.startswith(SIGNATURE):
        raise ValueError("it is not a PNG file")
    chunks, packed, at = {}, [], len(SIGNATURE)
    while at + 8 <= len(data):
        length, kind = struct.unpack(">I4s", data[at:at + 8])
        if kind == b"IDAT":
            packed.append(data[at + 8:at + 8 + length])
        else:
            chunks[kind] = data[at + 8:at + 8 + length]
        at += length + 12
    try:
        width, height, depth, colour, _, _, interlaced = struct.unpack(">IIBBBBB", chunks[b"IHDR"])
    except (KeyError, struct.error):
        raise ValueError("it is damaged") from None
    check_size(width, height)
    if depth != 8 or colour not in CHANNELS or interlaced:
        raise Unread
    try:
        raw = zlib.decompress(b"".join(packed))
    except zlib.error:
        raise ValueError("it is damaged") from None
    n, palette, clear = CHANNELS[colour], chunks.get(b"PLTE", b""), chunks.get(b"tRNS", b"")
    stride = width * n
    if len(raw) < height * (stride + 1):
        raise ValueError("it is damaged")
    if not slow and width * height > SLOW_MOST and raw[0:height * (stride + 1):stride + 1].translate(None, b"\x00\x02"):
        raise Unread
    if colour == 3:  # tRNS gives an alpha for each of the first palette entries
        if len(palette) % 3:
            raise ValueError("it is damaged")
        count = len(palette) // 3
        inks = [bytes(palette[i::3]) + bytes(256 - count) for i in range(3)]
        inks.append(bytes(clear[:count]) + b"\xff" * (count - len(clear[:count])) + bytes(256 - count))
    opaque = b"\xff" * width
    # tRNS names one colour, in 16-bit numbers, that is clear: grey's as a table of alphas, RGB's found where it is.
    key = bytes(clear[1::2]) if colour in (0, 2) and len(clear) >= 2 * n else None
    if colour == 0 and key is not None:
        opaque = None
        alphas = bytes(0 if i == key[0] else 255 for i in range(256))
    rgba = bytearray(width * height * 4)
    for y, line in enumerate(unfilter(raw, width, height, n)):
        out = memoryview(rgba)[y * width * 4:(y + 1) * width * 4]
        if colour == 6:
            out[:] = line
        elif colour == 2:
            for i in range(3):
                out[i::4] = line[i::3]
            out[3::4] = opaque
            if key is not None:
                at = line.find(key)
                while at >= 0:
                    if at % 3 == 0:
                        out[at // 3 * 4 + 3] = 0
                    at = line.find(key, at + 1)
        elif colour == 0:
            for i in range(3):
                out[i::4] = line
            out[3::4] = opaque or line.translate(alphas)
        elif colour == 4:
            for i in range(3):
                out[i::4] = line[0::2]
            out[3::4] = line[1::2]
        else:
            if line and max(line) >= count:
                raise ValueError("it is damaged")
            for i in range(4):
                out[i::4] = line.translate(inks[i])
        out.release()
    return width, height, pixels_of(rgba)


def dimensions(data, kind):
    """A picture file's width and height from its first bytes, or None where they are not found there."""
    try:
        if kind == "image/png" and data[12:16] == b"IHDR":
            return struct.unpack(">II", data[16:24])
        if kind == "image/gif" and data[:4] == b"GIF8":
            return struct.unpack("<HH", data[6:10])
        if kind == "image/jpeg" and data[:2] == b"\xff\xd8":
            at = 2
            while at + 9 < len(data) and data[at] == 0xff:
                marker = data[at + 1]
                if 0xc0 <= marker <= 0xcf and marker not in (0xc4, 0xc8, 0xcc):
                    height, width = struct.unpack(">HH", data[at + 5:at + 9])
                    return width, height
                at += 2 + struct.unpack(">H", data[at + 2:at + 4])[0]
        if kind == "image/webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            if data[12:16] == b"VP8X":
                return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
            if data[12:16] == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30])
                return w & 0x3fff, h & 0x3fff
            if data[12:16] == b"VP8L":
                bits = int.from_bytes(data[21:25], "little")
                return (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1
        if kind == "image/svg+xml":
            top = re.search(rb"<svg\b[^>]*>", data[:4096])
            if top:
                size = [re.search(rb'(?<![\w-])%s\s*=\s*["\']\s*([\d.]+)\s*(px)?\s*["\']' % k, top.group(0)) for k in (b"width", b"height")]
                if all(size):
                    return tuple(max(1, round(float(s.group(1)))) for s in size)
    except (struct.error, ValueError, IndexError):
        pass
    return None


def by_ffmpeg(path):
    """Reads a picture file with ffmpeg, which writes it as a PAM of red, green, blue and alpha: (width, height, pixels)."""
    if not os.access(FFMPEG, os.X_OK):
        raise Unread
    r, w = os.pipe()
    try:
        pid = os.posix_spawn(FFMPEG, [FFMPEG, "-v", "error", "-nostdin", "-i", "file:" + path, "-frames:v", "1",
                                      "-f", "image2pipe", "-c:v", "pam", "-pix_fmt", "rgba", "-"], os.environ,
                             file_actions=[(os.POSIX_SPAWN_DUP2, w, 1), (os.POSIX_SPAWN_OPEN, 2, "/dev/null", os.O_WRONLY, 0)])
    except OSError:
        os.close(r)
        raise Unread from None
    finally:
        os.close(w)
    got = bytearray()
    with open(r, "rb", buffering=0) as f:
        while True:
            more = f.read(1 << 20)
            if not more:
                break
            got += more
            if len(got) > MOST * 4 + 4096:  # (not what it said it was: no more is wanted)
                os.kill(pid, 9)
                break
    os.waitpid(pid, 0)
    end = got.find(b"ENDHDR\n", 0, 4096)
    if not got.startswith(b"P7\n") or end < 0:
        raise ValueError("it is not a picture, or not of a kind Paint knows")
    fields = dict(line.split(b" ", 1) for line in bytes(got[3:end]).split(b"\n") if b" " in line)
    try:
        width, height = int(fields[b"WIDTH"]), int(fields[b"HEIGHT"])
    except (KeyError, ValueError):
        raise ValueError("it is damaged") from None
    check_size(width, height)
    end += 7
    if fields.get(b"DEPTH") != b"4" or len(got) < end + width * height * 4:
        raise ValueError("it is damaged")
    del got[:end]
    del got[width * height * 4:]
    return width, height, pixels_of(got)


def by_screen(data, kind, width=0, height=0):
    """A picture file drawn by the screen, at its own size or at the size given: (width, height, pixels)."""
    try:
        drawn = wimp.rasterise(data, kind, width, height)
    except ossys.Error:
        raise ValueError("it is not a picture, or not of a kind Paint knows") from None
    return drawn["width"], drawn["height"], pixels_of(bytearray(drawn["data"]))


def read_picture(path):
    """A picture file: (width, height, pixels), and the size it had if it has been drawn smaller to fit."""
    kind = MEDIA.get(path.rsplit(".", 1)[-1].lower(), "image/png")
    with open(path, "rb") as f:
        data = f.read()
    if data.startswith(SIGNATURE):
        kind = "image/png"
    size = dimensions(data, kind)
    if size and kind != MEDIA["svg"]:
        check_size(*size)
    if kind == "image/png":
        try:
            return read_png(data), None
        except Unread:
            pass
        try:
            return by_ffmpeg(path), None
        except Unread:
            return read_png(data, slow=True), None
    if kind == MEDIA["svg"]:
        # The screen draws it; what it gives back must fit one call, so one larger than that is drawn smaller.
        if size and (size[0] * size[1] > RASTER_MOST or max(size) > 1024):
            scale = min(1024 / max(size), math.sqrt(RASTER_MOST / (size[0] * size[1])))
            return by_screen(data, kind, max(1, int(size[0] * scale)), max(1, int(size[1] * scale))), size
        return by_screen(data, kind), None
    if size and size[0] * size[1] <= RASTER_MOST and max(size) <= 1024:
        return by_screen(data, kind), None
    try:
        return by_ffmpeg(path), None
    except Unread:
        raise ValueError(f"it is too large for the screen to draw for Paint, and {FFMPEG}, which reads it, is not there") from None


def fit(width, height):
    """The zoom a picture starts at, as (magnified, shrunk): the largest at which it is no more than 400 pixels either
    way, or, for one larger than that, the largest no more than 1:1 at which it fits the room it is first given."""
    if max(width, height) <= 400:
        return max(z for z in MAGS if max(width, height) * z <= 400), 1
    return next(((1, k) for _, k in ORDER[::-1][4:] if -(-width // k) <= VIEW[0] and -(-height // k) <= VIEW[1]), ORDER[0])


class Step:
    """One step of the history: for each row it changed, where its span starts and that span's pixels before and after
    (None: nothing). While a stroke goes on the spans grow (`touch`, before the pixels change); `close` takes the after."""

    def __init__(self, rows=None):
        self.spans, self.rows, self.size = {}, rows or [], 0
        if rows:
            self.size = sum(len(b) * 4 + (len(a) * 4 if a is not None else 0) for _, _, b, a in rows)

    def touch(self, px, wide, y, x0, x1):
        base, span = y * wide, self.spans.get(y)
        if span is None:
            self.spans[y] = [x0, x1, px[base + x0:base + x1]]
            return
        a, b, before = span
        if x0 < a:
            before, a = px[base + x0:base + a] + before, x0
        if x1 > b:
            before, b = before + px[base + b:base + x1], x1
        span[:] = [a, b, before]

    def close(self, px, wide):
        self.rows = [(y, a, before, px[y * wide + a:y * wide + b]) for y, (a, b, before) in self.spans.items()]
        self.spans = {}
        self.size = sum(len(before) * 8 for _, _, before, _ in self.rows)


class Paint:
    def __init__(self, path):
        # A picture to open is read before anything is shown: the icon (made by load, being "auto" in the file)
        # would end the desktop's busy dots while a large file was still being read.
        picture, was, failed = (32, 32, blank(32, 32)), None, None
        if path and os.path.exists(path):
            try:
                picture, was = read_picture(path)
            except MemoryError:
                failed, path = f"Could not open '{path}': there is not the memory for it.", None
            except (OSError, ValueError) as e:
                failed, path = f"Could not open '{path}': {e}.", None
        # The objects (the icon is made now); the rest are made when they are wanted.
        self.tb = toolbox.load(os.path.join(APP, "Res"))
        self.win = self.form = self.surface = None
        self.chosen, self.painting, self.grid = 0, False, True
        self.path, self.modified = None, False
        self.steps, self.at, self.saved, self.cur = [], 0, 0, None   # the history: Steps, how many are applied, the count when saved (None: not reachable), the stroke going on
        self.after_save = None      # (the save box that Save in Discard/Cancel/Save or Quit's box opened, what then: "close" or "new")
        self.wanted = None          # the size of a new picture asked for while the present one had changes not saved
        self.damage = []            # rectangles of the surface drawn since the last present
        self.last = None            # the cell the stroke reached last
        self.dragging = None        # a scroll bar's slider being dragged: ("v" or "h", where the pointer was on it)
        if not path and not failed:
            self.ask_size()
            return
        if failed:
            self.say(failed)
        self.show(*picture, path)
        if was:  # (said once the window is there, so that the box is in front of it)
            self.say(f"'{path}' is {was[0]} by {was[1]}: it has been drawn smaller, {picture[0]} by {picture[1]}, the largest the screen draws for Paint at once.")

    def say(self, message):
        self.tb.say(message)

    def ask_size(self):
        """RISC OS Paint's "Create new sprite" box. (A picture's name is its file's, given when it is saved.)"""
        if self.form is None:
            # The Window "new" has the two number gadgets ("width", "height", 1 to 16384, checked before OK is
            # reported), Cancel and OK (the default, which Return presses). Beside the picture if there is one.
            self.form = self.tb.create("new", beside=self.win)

    def create(self):
        """OK in the box: a new, empty picture of the size asked for takes the place of the present one."""
        values = self.form.values()
        width, height = int(values["width"]), int(values["height"])
        if width * height > MOST:
            return self.say(f"A picture of {width} by {height} is {width * height:,} pixels, and Paint's pictures have at most {MOST:,} (8192 by 4096, say).")
        self.form.close()
        self.form = None
        self.wanted = (width, height)
        if self.modified:
            # Asked first, saying why; the answer comes back with the reason "new".
            name = os.path.basename(self.path or "Untitled")
            self.tb.ask("dcs", self.win, f"'{name}' has changes that are not saved. Discard them and make a new picture?", why="new")
            return None
        return self.new_picture()

    def new_picture(self):
        """The new, empty picture asked for takes the place of the present one."""
        (width, height), self.wanted = self.wanted, None
        try:
            px = blank(width, height)
        except MemoryError:
            self.say(f"There is not the memory for a picture of {width} by {height}.")
            return None if self.win is not None else False
        self.show(width, height, px, None)

    def show(self, width, height, px, path):
        self.px = None  # (the old picture let go first)
        self.px, self.path, self.wide, self.high = px, path, width, height
        self.steps, self.at, self.saved, self.cur = [], 0, 0, None
        self.zoom_to(*fit(width, height), whole=True)
        self.set_modified(False)

    def set_modified(self, on):
        """Whether the picture has changes not saved: the title's star, and asking before they are lost."""
        if on != self.modified and self.win is not None:
            self.modified = on
            self.tb.set_modified(self.win, on)

    # ---- The view: the part of the picture in sight, drawn into a pixel surface the size of the window ------------

    def on_screen(self):
        """The picture's size on the screen at the zoom."""
        return -(-self.wide * self.mag // self.shrink), -(-self.high * self.mag // self.shrink)

    def layout(self, size=None):
        """Where things are in the window: the picture's part (vw by vh), the scroll bars where it does not all fit
        (vb, hb: their widths, or 0), then the colours. With no size given, the size that suits the picture."""
        sw, sh = self.on_screen()
        if size is None:
            vw, vh = min(sw, VIEW[0]), max(min(sh, VIEW[1]), 250)
            vb, hb = (BAR if sh > vh else 0), (BAR if sw > vw else 0)
            size = (vw + vb + STRIP, max(vh + hb, 250))
        else:
            vb = hb = 0
            for _ in range(3):
                vw, vh = max(1, size[0] - STRIP - vb), max(1, size[1] - hb)
                vb, hb = (BAR if sh > vh else 0), (BAR if sw > vw else 0)
        self.vw, self.vh, self.vb, self.hb = vw, vh, vb, hb
        return size

    def seen(self):
        """How many of the picture's pixels the view holds whole, across and down."""
        return self.vw * self.shrink // self.mag, self.vh * self.shrink // self.mag

    def clamp(self, ox, oy):
        across, down = self.seen()
        return max(0, min(self.wide - across, ox)), max(0, min(self.high - down, oy))

    def zoom_to(self, mag, shrink, whole=False, at=None):
        """Shows the picture at a zoom, in a window the size that suits it. The point of the picture at `at` (a place in
        the view) stays there; with none, the middle of what was seen stays in the middle, or, when all of it was seen
        (or `whole`), the picture starts at its top left."""
        if not whole:
            across, down = self.seen()
            sx, sy = at or (self.vw // 2, self.vh // 2)
            whole = at is None and across >= self.wide and down >= self.high
            px, py = self.ox + sx * self.shrink / self.mag, self.oy + sy * self.shrink / self.mag
        self.mag, self.shrink = mag, shrink
        size = self.layout()
        if at is not None:
            size = (self.surface.width, self.surface.height)
            self.layout(size)
        if whole:
            self.ox, self.oy = 0, 0
        else:
            sx, sy = at or (self.vw // 2, self.vh // 2)
            self.ox, self.oy = self.clamp(int(px - sx * shrink / mag), int(py - sy * shrink / mag))
        if self.win is None:
            self.win = wimp.create_canvas(self.path or "Untitled", *size)
            self.tb.attach_menu(self.win, "picture-menu")
            self.surface = wimp.Surface(self.win, *size, "RGBX")
            self.win.set_input(True, False)
        elif at is None:
            self.win.set_size(*size)
        self.fit_surface(size)
        self.tb.set_title(self.win, self.path or "Untitled")
        self.menus()
        self.draw_all()

    def fit_surface(self, size):
        """The surface the size of the window's contents."""
        if (self.surface.width, self.surface.height) != tuple(size):
            self.screen = None
            self.surface.resize(*size)
        self.screen = self.surface.pixels.cast("I")

    def menus(self):
        """Keeps the menus' ticks and the save boxes' names to the picture's state."""
        for name, zoom in ZOOMS.items():
            self.tb.entry("zoom-menu", name, ticked=zoom == (self.mag, self.shrink))
        self.tb.entry("picture-menu", "grid", ticked=self.grid, greyed=self.mag < GRID_FROM)
        for k in ("png", "svg"):
            self.tb.entry("save-menu", k, keys="F3" if k == self.kind() else "")
            self.tb.set("save-" + k, "file", os.path.splitext(self.path or "Picture")[0] + "." + k)
            self.tb.set("save-" + k, "path", self.path or "")
        self.tb.entry("save-menu", "svg", greyed=self.wide * self.high > SVG_MOST)
        self.tb.entry("picture-menu", "undo", greyed=self.at == 0)
        self.tb.entry("picture-menu", "redo", greyed=self.at == len(self.steps))
        self.tb.set("dcs", "message", f"'{os.path.basename(self.path or 'Untitled')}' has changes that are not saved.")

    def fill(self, x, y, w, h, colour):
        """Fills a rectangle of the surface with a colour."""
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.surface.width, x + w), min(self.surface.height, y + h)
        if x1 > x0 and y1 > y0:
            run, sw, screen = array("I", [colour]) * (x1 - x0), self.surface.width, self.screen
            for row in range(y0, y1):
                screen[row * sw + x0:row * sw + x1] = run

    def frame(self, x, y, w, h, colour, t=1):
        self.fill(x, y, w, t, colour)
        self.fill(x, y + h - t, w, t, colour)
        self.fill(x, y, t, h, colour)
        self.fill(x + w - t, y, t, h, colour)

    def render(self, sx0, sy0, sx1, sy1):
        """Draws the part of the view from (sx0, sy0) up to (sx1, sy1), in points of the screen. A pixel is magnified
        by copying it along the row and the row down; shrunk, every k-th pixel of every k-th row is shown. Where there
        is nothing a pale check shows: within each pixel when they are large, of several if small; a pixel that shows
        what is behind it shows white behind it."""
        sx0, sy0, sx1, sy1 = max(0, sx0), max(0, sy0), min(self.vw, sx1), min(self.vh, sy1)
        if sx1 <= sx0 or sy1 <= sy0:
            return
        self.damage.append((sx0, sy0, sx1 - sx0, sy1 - sy0))
        mag, k, wide, px, ox = self.mag, self.shrink, self.wide, self.px, self.ox
        n, sw, screen = sx1 - sx0, self.surface.width, self.screen
        back = array("I", [BACK]) * n
        # The picture's columns in this part: from c0 (its left edge at `start` on the screen) to c1.
        if mag > 1:
            c0, c1 = ox + sx0 // mag, min(wide, ox + -(-sx1 // mag))
            start, m = (c0 - ox) * mag, max(0, c1 - c0)
            out = m * mag
        else:
            c0, c1 = ox + sx0 * k, min(wide, ox + sx1 * k)
            start, m = sx0, max(0, -(-(c1 - c0) // k))
            out = m
        grid = self.grid and mag >= GRID_FROM
        checks = {}

        def check(lower, parity):
            """The check behind nothing, along this part's columns: for a row's upper or lower half (large pixels), or
            for rows of a parity of cells (small)."""
            key = lower if mag >= 8 else parity
            if key not in checks:
                if mag >= 8:
                    half = mag // 2
                    unit = [CHECK] * half + [WHITE] * (mag - half) if not lower else [WHITE] * half + [CHECK] * (mag - half)
                    checks[key] = array("I", unit) * m
                else:
                    cell = max(1, 4 * k // mag)
                    cols = range(c0, c0 + m * k, k) if mag == 1 else range(c0, c0 + m)
                    line = array("I", [WHITE if (c // cell + parity) % 2 == 0 else CHECK for c in cols])
                    checks[key] = spread(line, mag)
            return checks[key]

        def spread(src, z):
            if z == 1:
                return src
            line = array("I", [0]) * (len(src) * z)
            for i in range(z):
                line[i::z] = src
            return line

        def finish(line):
            line = line[sx0 - start:sx1 - start]
            return line + back[len(line):] if len(line) < n else line

        if m:
            gridline = finish(array("I", [LINES]) * out) if grid else None
        made, line = None, back
        cell = max(1, 4 * k // mag)
        for sy in range(sy0, sy1):
            if mag > 1:
                py, sub = self.oy + sy // mag, sy % mag
            else:
                py, sub = self.oy + sy * k, 0
            if py >= self.high or not m:
                line = back
            elif grid and sub == 0:
                line = gridline
            elif made != (py, mag >= 8 and sub * 2 >= mag):
                made = (py, mag >= 8 and sub * 2 >= mag)
                base = py * wide
                src = px[base + c0:base + c1:k] if k > 1 else px[base + c0:base + c1]
                with memoryview(src) as words, words.cast("B") as data:
                    alpha = bytes(data[3::4])
                z = spread(src, mag)
                if alpha.count(255) != len(alpha):
                    for run in NOT_OPAQUE.finditer(alpha):
                        a, b = run.span()
                        if alpha.count(0, a, b) == b - a:
                            z[a * mag:b * mag] = check(made[1], (py // cell) % 2)[a * mag:b * mag]
                        else:
                            behind = check(made[1], (py // cell) % 2)
                            for i in range(a, b):
                                z[i * mag:(i + 1) * mag] = behind[i * mag:(i + 1) * mag] if not alpha[i] else array("I", [over_white(src[i])]) * mag
                if grid:
                    z[0::mag] = array("I", [LINES]) * m
                line = finish(z)
            at = sy * sw + sx0
            screen[at:at + n] = line

    def bars(self):
        """The scroll bars, where the picture does not all fit: a slider in a trough, as long as the part seen."""
        sw, sh = self.on_screen()
        if self.vb:
            self.fill(self.vw, 0, self.vb, self.vh + self.hb, TROUGH)
            top, length = self.slider(self.oy, self.high, self.vh, sh)
            self.fill(self.vw + 2, top, self.vb - 4, length, SLIDER)
        if self.hb:
            self.fill(0, self.vh, self.vw, self.hb, TROUGH)
            left, length = self.slider(self.ox, self.wide, self.vw, sw)
            self.fill(left, self.vh + 2, length, self.hb - 4, SLIDER)
        if self.vb and self.hb:
            self.fill(self.vw, self.vh, self.vb, self.hb, BACK)
        if self.hb:
            self.fill(self.vw + self.vb, self.vh, STRIP, self.hb, BACK)
        self.damage.append((self.vw, 0, self.vb, self.surface.height))
        self.damage.append((0, self.vh, self.vw + self.vb, self.surface.height - self.vh))

    def slider(self, offset, whole, room, on_screen):
        """Where a slider starts in its trough and how long it is."""
        length = max(16, min(room, room * room // max(1, on_screen)))
        top = round((room - length) * offset / max(1, whole - room * self.shrink / self.mag)) if on_screen > room else 0
        return max(0, min(room - length, top)), length

    def colours(self):
        left = self.vw + self.vb
        self.fill(left, 0, STRIP, self.surface.height, BACK)
        for i, ink in enumerate(INKS):
            x, y = left + 10 + (i % 2) * 30, 10 + (i // 2) * 30
            self.fill(x, y, 26, 26, ink or WHITE)
            self.frame(x, y, 26, 26, BLACK)
            if ink == 0:
                for d in range(26):
                    self.fill(x + d, y + d, 1, 1, BLACK)
                    self.fill(x + 25 - d, y + d, 1, 1, BLACK)
            if i == self.chosen:
                self.frame(x - 4, y - 4, 34, 34, BLACK, 3)
        self.damage.append((left, 0, STRIP, self.surface.height))

    def draw_view(self):
        self.render(0, 0, self.vw, self.vh)
        self.bars()

    def draw_all(self):
        self.draw_view()
        self.colours()
        self.present()

    def present(self):
        if self.damage and self.surface is not None:
            self.surface.present(*self.damage)
        self.damage = []

    # ---- Painting --------------------------------------------------------------------------------------------------

    def cell(self, x, y):
        """The cell of the picture at a point of the view: a pixel at 1:1 and above, the block one point of the
        screen stands for below."""
        if self.mag > 1:
            return self.ox + x // self.mag, self.oy + y // self.mag
        return x, y

    def put(self, cx, cy):
        """Paints a cell with the colour chosen: its pixels change (noted for Undo) and it is drawn again."""
        mag, k, ink = self.mag, self.shrink, INKS[self.chosen]
        if mag > 1:
            x0, y0, sx, sy, size = cx, cy, (cx - self.ox) * mag, (cy - self.oy) * mag, mag
        else:
            x0, y0, sx, sy, size = self.ox + cx * k, self.oy + cy * k, cx, cy, 1
        if not (0 <= sx < self.vw and 0 <= sy < self.vh and 0 <= x0 < self.wide and 0 <= y0 < self.high):
            return
        x1, y1 = min(self.wide, x0 + k), min(self.high, y0 + k)
        changed = False
        for y in range(y0, y1):
            base = y * self.wide
            if self.px[base + x0:base + x1].count(ink) != x1 - x0:
                if self.cur is None:
                    self.cur = Step()
                    self.push(self.cur)
                self.cur.touch(self.px, self.wide, y, x0, x1)
                self.px[base + x0:base + x1] = array("I", [ink]) * (x1 - x0)
                changed = True
        if changed:
            self.render(sx, sy, sx + size, sy + size)

    def paint(self, event):
        """Paints where the pointer is, and along the way from where it was last in this stroke."""
        here = self.cell(event["x"], event["y"])
        if not (0 <= event["x"] < self.vw and 0 <= event["y"] < self.vh) and self.last is None:
            return
        (x, y), (x1, y1) = self.last or here, here
        self.last = here
        # (Bresenham's line from the last cell to this one: a quick stroke leaves no gaps.)
        dx, dy = abs(x1 - x), -abs(y1 - y)
        step_x, step_y, error = (1 if x < x1 else -1), (1 if y < y1 else -1), dx + dy
        for _ in range(dx - dy + 1):
            self.put(x, y)
            if (x, y) == (x1, y1):
                break
            twice = 2 * error
            if twice >= dy:
                error, x = error + dy, x + step_x
            if twice <= dx:
                error, y = error + dx, y + step_y

    def end_stroke(self):
        self.painting, self.last = False, None
        if self.cur is not None:
            self.cur.close(self.px, self.wide)
            self.cur = None
            self.trim()

    def push(self, step):
        """A new step after the ones applied (those undone are lost, and a save among them is no longer reachable)."""
        del self.steps[self.at:]
        if self.saved is not None and self.saved > self.at:
            self.saved = None
        self.steps.append(step)
        self.at = len(self.steps)
        self.trim()
        self.set_modified(self.at != self.saved)
        self.menus()
        return step

    def trim(self):
        """The oldest steps let go while there are too many, or they hold too much (the newest is always kept)."""
        held = sum(s.size for s in self.steps)
        while len(self.steps) > 1 and (len(self.steps) > HISTORY or held > MEMORY):
            held -= self.steps.pop(0).size
            self.at -= 1
            # (The state the oldest step led from is gone: a save at the start can no longer be reached, one after it moves down.)
            self.saved = None if self.saved is None or self.saved < 1 else self.saved - 1

    def step(self, redo):
        """Undo or Redo: the pixels of one step put back."""
        self.end_stroke()
        if not (self.at < len(self.steps) if redo else self.at > 0):
            return None
        step = self.steps[self.at if redo else self.at - 1]
        for y, x0, before, after in step.rows:
            at = y * self.wide + x0
            self.px[at:at + len(before)] = (after if after is not None else array("I", [0]) * len(before)) if redo else before
        self.at += 1 if redo else -1
        self.set_modified(self.at != self.saved)
        self.menus()
        self.draw_all()

    def clear(self):
        """Clear: every pixel nothing. The step keeps, for each row with something in it, that part of it before."""
        self.end_stroke()
        rows, wide = [], self.wide
        with memoryview(self.px) as words, words.cast("B") as data:
            for y in range(self.high):
                alpha = bytes(data[y * wide * 4 + 3:(y + 1) * wide * 4:4])
                a, b = wide - len(alpha.lstrip(b"\x00")), len(alpha.rstrip(b"\x00"))
                if a < b:
                    rows.append((y, a, self.px[y * wide + a:y * wide + b], None))
        for y, a, before, _ in rows:
            self.px[y * wide + a:y * wide + a + len(before)] = array("I", [0]) * len(before)
        if rows:
            self.push(Step(rows))
        self.draw_all()

    def set_grid(self, on):
        self.grid = on
        self.menus()
        self.draw_all()

    # ---- Moving over the picture -----------------------------------------------------------------------------------

    def scroll_to(self, ox, oy, always=False):
        ox, oy = self.clamp(ox, oy)
        if always or (ox, oy) != (self.ox, self.oy):
            self.ox, self.oy = ox, oy
            self.draw_view()
            self.present()

    def move(self, dx, dy):
        """The arrow keys: moves over a picture larger than the window, a quarter of the window at a time."""
        across, down = self.seen()
        self.scroll_to(self.ox + dx * max(1, across // 4), self.oy + dy * max(1, down // 4))

    def wheel(self, event):
        ctrl = event.get("modifiers", 0) & 2
        dx, dy = event.get("dx", 0), event.get("dy", 0)
        if ctrl and dy:  # Ctrl and the wheel: a zoom in or out, about the point under the pointer
            i = ORDER.index((self.mag, self.shrink)) + (1 if dy > 0 else -1)
            if 0 <= i < len(ORDER) and 0 <= event["x"] < self.vw and 0 <= event["y"] < self.vh:
                self.end_stroke()
                self.zoom_to(*ORDER[i], at=(event["x"], event["y"]))
            return
        if event.get("shift") and not dx:
            dx, dy = -dy, 0
        unit = max(1, WHEEL * self.shrink // self.mag)
        self.scroll_to(self.ox + round(dx * unit), self.oy - round(dy * unit))

    def bar_press(self, which, at):
        """The select button on a scroll bar: on the slider it is dragged; elsewhere the view moves a page that way."""
        sw, sh = self.on_screen()
        offset, whole, room, total = (self.oy, self.high, self.vh, sh) if which == "v" else (self.ox, self.wide, self.vw, sw)
        start, length = self.slider(offset, whole, room, total)
        if start <= at < start + length:
            self.dragging = (which, at - start)
            return
        across, down = self.seen()
        page = (down if which == "v" else across) * (1 if at >= start + length else -1)
        self.scroll_to(self.ox + (page if which == "h" else 0), self.oy + (page if which == "v" else 0))

    def bar_drag(self, event):
        which, grip = self.dragging
        sw, sh = self.on_screen()
        whole, room, total, at = (self.high, self.vh, sh, event["y"]) if which == "v" else (self.wide, self.vw, sw, event["x"])
        _, length = self.slider(0, whole, room, total)
        across, down = self.seen()
        most = whole - (down if which == "v" else across)
        offset = round((at - grip) * most / max(1, room - length))
        self.scroll_to(offset if which == "h" else self.ox, offset if which == "v" else self.oy)

    # ---- Files -----------------------------------------------------------------------------------------------------

    def kind(self):
        """The kind of file the picture is saved as unless another is asked for: SVG if it came from one (and is not too large for one)."""
        return "svg" if (self.path or "").lower().endswith(".svg") and self.wide * self.high <= SVG_MOST else "png"

    def save_as(self):
        """F3: the save box for the kind of file the picture is (the SaveAs object for it)."""
        return self.tb.show("save-" + self.kind())

    def save_now(self):
        """Ctrl-S: back to the picture's file, or the save box for one that has none or whose file cannot be written."""
        # (A file not there, or no longer, is made.)
        if self.path and (os.access(self.path, os.W_OK) or not os.path.lexists(self.path)):
            self.save(self.path)
        else:
            self.save_as()

    def save(self, to, box=None):
        """Saves the picture. Saved from the box that Save in Discard/Cancel/Save (or Quit's) opened, it then goes on
        with what was asked about (closing: False ends run)."""
        self.end_stroke()
        svg = to.lower().endswith(".svg")
        if svg and self.wide * self.high > SVG_MOST:
            return self.say(f"Paint saves SVG only for pictures of at most {SVG_MOST:,} pixels (512 by 512): an SVG of a rectangle for each run of a colour in a larger one would be too large. Save it as a PNG.")
        try:
            if svg:
                wide = self.wide
                write_svg(to, [[colour_of(w) for w in self.px[y * wide:(y + 1) * wide]] for y in range(self.high)])
            else:
                write_png(to, self.px, self.wide, self.high)
        except OSError as e:
            return self.say(f"Could not save '{to}': {e.strerror}.")
        except MemoryError:
            return self.say(f"Could not save '{to}': there is not the memory for it.")
        self.path = to
        self.saved = self.at
        self.menus()
        self.set_modified(False)
        self.tb.set_title(self.win, to)
        if box is not None and self.after_save and box == self.after_save[0]:
            what, self.after_save = self.after_save[1], None
            return self.go_on(what)

    def save_then(self, what):
        """Save in Discard/Cancel/Save or Quit's box: saved where it came from, else a save box first; then what was
        asked about ("new": the new picture; else Paint closes)."""
        if not self.path:
            self.after_save = (self.save_as().id(), what)
            return None
        self.save(self.path)
        return None if self.modified else self.go_on(what)

    def go_on(self, what):
        """Discard, or saved: the new picture asked for, or (closing) the window goes, and Paint with it."""
        return self.new_picture() if what == "new" and self.wanted else self.close()

    def cancelled(self, what):
        if what == "new":
            self.wanted = None

    def close(self):
        """The picture's window goes, and Paint with it (False ends run)."""
        self.win.close()
        return False

    def form_gone(self, closed):
        """Create new picture closed (or Cancel): with no picture shown, Paint ends (False ends run)."""
        if not closed:
            self.form.close()
        self.form = None
        if self.win is None:
            return False

    def zoom(self, name):
        self.end_stroke()
        zoom = fit(self.wide, self.high) if name == "fit" else ZOOMS.get(name)
        if zoom and zoom != (self.mag, self.shrink):
            self.zoom_to(*zoom)

    def run(self):
        # The Toolbox's events by name; and the picture's own (the canvas, with raw input) as the desktop sends them.
        handlers = {
            "new-picture": lambda e: self.ask_size(),
            "new.ok.clicked": lambda e: self.create(),
            "new.cancel.clicked": lambda e: self.form_gone(False),
            "new.closed": lambda e: self.form_gone(True),
            "save": lambda e: self.save(e.value, e.wimp.get("target")),
            "dcs.discard": lambda e: self.go_on(e.value),
            "dcs.save": lambda e: self.save_then(e.value),
            "dcs.cancel": lambda e: self.cancelled(e.value),
            "quit.quit": lambda e: sys.exit(),
            "quit.save": lambda e: self.save_then("close"),
            "clear": lambda e: self.clear(),
            "undo": lambda e: self.step(False),
            "redo": lambda e: self.step(True),
            "zoom": lambda e: self.zoom(e.component),
            "grid": lambda e: self.set_grid(not self.grid),
        }
        while True:
            # (A batch at once: every pointer movement in it is painted, and what changed is presented once.)
            for e in wimp.poll_input(-1, 64):
                if e["kind"] == "pointer-down" and e.get("button") == 3:
                    e["button"] = 2  # (raw input numbers the right button 3; the desktop's menu button is 2)
                event = self.tb.event(e)
                if event is None:
                    continue
                handler = handlers.get(event.name) if event.name else self.canvas_event
                if handler is not None and handler(event if event.name else event.wimp) is False:
                    return
            self.present()

    def canvas_event(self, event):
        """The picture's own events (its canvas), and the window closing: then Paint ends (False ends run)."""
        kind, target = event["kind"], event["target"]
        if kind == "window-closed" and self.win is not None and target == self.win.id():
            return False
        if self.win is None or target != self.win.id():
            return None
        x, y = event.get("x", 0), event.get("y", 0)
        if kind == "pointer-down" and event.get("button") == 1:
            if x >= self.vw + self.vb:
                i = ((y - 10) // 30) * 2 + (x - self.vw - self.vb - 10) // 30
                if 0 <= i < len(PALETTE) and y >= 0:
                    self.chosen = i
                    self.colours()
            elif x >= self.vw and y < self.vh:
                self.bar_press("v", y)
            elif y >= self.vh and x < self.vw:
                self.bar_press("h", x)
            elif x < self.vw and y < self.vh:
                self.end_stroke()
                self.painting = True
                self.paint(event)
        elif kind == "pointer-move":
            if self.dragging and event.get("buttons", 1) & 1:
                self.bar_drag(event)
            elif self.painting and event.get("buttons", 1) & 1:
                self.paint(event)
            elif self.painting or self.dragging:  # (the button was let go where we did not hear it)
                self.dragging = None
                self.end_stroke()
        elif kind == "pointer-up":
            self.dragging = None
            self.end_stroke()
        elif kind == "wheel":
            self.wheel(event)
        elif kind == "window-resized" and (x, y) != (self.surface.width, self.surface.height) and x > 0 and y > 0:
            # (A size we asked for ourselves has been drawn for already.)
            self.end_stroke()
            self.layout((x, y))
            self.fit_surface((x, y))
            self.ox, self.oy = self.clamp(self.ox, self.oy)
            self.draw_all()
        elif kind == "key-down":
            key, ctrl = event.get("text", ""), event.get("modifiers", 0) & 2
            across, down = self.seen()
            if key == "F3":
                self.save_as()
            elif ctrl and key == "s":
                self.save_now()
            elif key == "F8" or (ctrl and key == "z"):
                self.step(False)
            elif key == "F9" or (ctrl and key in ("Z", "y")):
                self.step(True)
            elif key.startswith("Arrow"):
                self.move(*{"Left": (-1, 0), "Right": (1, 0), "Up": (0, -1), "Down": (0, 1)}.get(key[5:], (0, 0)))
            elif key in ("PageUp", "PageDown"):
                self.scroll_to(self.ox, self.oy + (down if key == "PageDown" else -down))
            elif key in ("Home", "End"):
                self.scroll_to(0 if key == "Home" else self.wide, 0 if key == "Home" else self.high)


def main(argv=None):
    argv = sys.argv if argv is None else argv
    Paint(os.path.abspath(argv[1]) if len(argv) > 1 else None).run()


if __name__ == "__main__":
    main()
