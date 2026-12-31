"""PDFs, pictures and office documents, as Angus is given them (ADR 0185): words, or a picture drawn anew.

  kind_of      what a file is, by its first bytes: "pdf", "office", a picture's format, "old", "photo", or "" for anything else
  read         the words or the pictures of one, for actions.show_file
  jpeg_size    a JPEG looked through: refused if anything is in it but what draws it

Any of these files may be hostile. So none is looked into here: each is copied to a folder in memory, which is lent, read-only, to one
of the system's programs in a process the kernel confines (/usr/libexec/angus-read, commands.hold), and what comes back is text or
bare pixels. The JPEG that is sent is made of those pixels by another such process, which never had the file.
"""

import base64
import hashlib
import json
import os
import re
import shutil
import threading

import actions as x     # (nothing of it is used before both are there)
import anguslib as a
import commands

STARTER = "/usr/libexec/angus-read"
CANNOT = "It could not be read in confinement here{}, so it was not read at all."
MUTOOL, FFMPEG = "/usr/bin/mutool", "/usr/bin/ffmpeg"
FILE_MOST = 50_000_000      # bytes of a file that is read so
SECONDS = 60                # each program may take
PAGES_MOST = 200            # of a PDF that are looked at
SCAN_MOST = 4               # pages given as pictures, where there are no words: what one question of the page's shows
SCANNED = 40                # letters a page, on average: a document with fewer is taken for a scan
SIDE, AREA = 1568, 1_150_000        # pixels of a picture that is sent: what no provider makes smaller (ADR 0185)
PIXELS_MOST = 60_000_000    # of a picture that is decoded
JPEG_MOST = 200_000         # bytes of a picture that is sent: the page's question holds four
PICTURES = {"PNG": "png_pipe", "JPEG": "jpeg_pipe", "GIF": "gif", "WebP": "webp_pipe", "BMP": "bmp_pipe", "TIFF": "tiff_pipe"}      # FFmpeg's reader for each, named so that it is no other
FIT = f"scale=w='max(1,trunc(iw*min(1,min({SIDE}/max(iw,ih),sqrt({AREA}/(iw*ih))))))':h='max(1,trunc(ih*min(1,min({SIDE}/max(iw,ih),sqrt({AREA}/(iw*ih))))))'"
WHITE = "format=rgba,split[a][b];[a]drawbox=color=white:t=fill:replace=1[w];[w][b]overlay=format=rgb"     # (what shows through is white)
WHY = {"password": "It has a password. Save a copy without one, and show that.", "large": "There is too much in it to be read.",
       "unknown": "It is an archive, and not a document that Angus can read: those are docx, odt, xlsx, ods, pptx and odp.", "broken": "It could not be read: it is damaged, or not what it says it is."}


def kind_of(data):
    """By a file's first bytes, never its name."""
    if b"%PDF-" in data[:1024]:
        return "pdf"
    for start, kind in ((b"PK\3\4", "office"), (b"\x89PNG\r\n\x1a\n", "PNG"), (b"\xff\xd8\xff", "JPEG"), (b"GIF87a", "GIF"), (b"GIF89a", "GIF"), (b"II*\0", "TIFF"), (b"MM\0*", "TIFF"), (b"\xd0\xcf\x11\xe0", "old")):
        if data.startswith(start):
            return kind
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "WebP"
    if data[:2] == b"BM" and data[6:10] == b"\0\0\0\0":
        return "BMP"
    return "photo" if data[4:8] == b"ftyp" and data[8:12] in (b"heic", b"heix", b"mif1", b"msf1", b"heif", b"avif", b"avis") else ""


class Gathered:
    """What a confined program wrote, up to `most` bytes; `ended` says that there was more."""

    def __init__(self, most, end):
        self.data, self.most, self.end, self.ended = bytearray(), most, end, False

    def add(self, data, _marked):
        self.data += data[:self.most + 1 - len(self.data)]
        if len(self.data) > self.most:
            self.ended = True
            self.end()


class Held:
    """One file, in a folder of its own that the confined programs lent it can read, and no other confined one sees. (With `with`: the folder goes at the end.)"""

    def __init__(self, data, stopped=lambda: False):
        self.where, self.stopped = "", stopped
        try:
            self.where = commands.place()
            with open(self.where + "/file", "wb") as f:
                f.write(data)
        except OSError as e:
            if self.where:
                shutil.rmtree(self.where, ignore_errors=True)
            raise x.Refused(f"It could not be copied, to be read: {e.strerror or e}.") from None
        self.file = self.where + "/file"

    def __enter__(self):
        return self

    def __exit__(self, *_):
        shutil.rmtree(self.where, ignore_errors=True)

    def run(self, args, most):
        """Runs one of the system's programs on it: (what it wrote, whether there was more than `most` bytes of it, what it said of errors)."""
        env = [("PATH", "/bin:/usr/bin"), ("LANG", "C.UTF-8"), ("HOME", "/")]
        wait, end, r, errors = commands.hold(STARTER, args, [(self.where, False)], env, CANNOT, apart=True)
        said = bytearray()

        def complaints():
            try:
                while data := errors.read(4096):
                    said.extend(data[:4096 - len(said)])
            except Exception:  # (it is gone)
                pass
        threading.Thread(target=complaints, daemon=True).start()
        got, _, why = commands.watch(end, wait, lambda: r.read(65536), self.stopped, out=Gathered(most + 1, end), seconds=SECONDS)
        if why:
            raise x.Refused("Stopped by the user." if why == "stopped" else f"It took more than {SECONDS} seconds to read, so it was given up.")
        if got.data[:1] != b"+":
            raise x.Refused(CANNOT.format(f" ({x.clean(bytes(got.data[1:200]).decode('utf-8', 'replace')) or 'it did not start'})"))
        return bytes(got.data[1:]), got.ended, bytes(said).decode("utf-8", "replace")


# ---- Pictures ----

def pixels(data):
    """(width, height, the pixels) of the one PPM a decoder wrote. Raises Refused for anything else."""
    m = re.match(rb"P6[ \n](\d{1,5})[ \n](\d{1,5})[ \n]255\n", data)
    w, h = (int(m[1]), int(m[2])) if m else (0, 0)
    if not (0 < w <= SIDE and 0 < h <= SIDE) or len(data) - m.end() != w * h * 3:
        raise x.Refused(WHY["broken"])
    return w, h, data[m.end():]


def jpeg_size(data):
    """The width and height of a JPEG with nothing in it but what draws it. Raises ValueError for any other: one with a comment, a
    camera's notes, a thumbnail, or something after its end."""
    at, size = 2, None
    if data[:2] != b"\xff\xd8":
        raise ValueError("start")
    while True:
        if at + 4 > len(data) or data[at] != 0xFF:
            raise ValueError("part")
        kind, n = data[at + 1], int.from_bytes(data[at + 2:at + 4], "big")
        if kind not in (0xC0, 0xC4, 0xDA, 0xDB, 0xDD, 0xE0) or n < 2 or at + 2 + n > len(data) or (kind == 0xE0 and (n != 16 or data[at + 4:at + 9] != b"JFIF\0" or data[at + 16:at + 18] != b"\0\0")):
            raise ValueError(f"part {kind:x}")
        if kind == 0xC0:
            size = int.from_bytes(data[at + 7:at + 9], "big"), int.from_bytes(data[at + 5:at + 7], "big")
        at += 2 + n
        if kind == 0xDA:
            break
    ends = re.search(rb"\xff[^\x00\xd0-\xd7]", data[at:])
    if not size or not all(size) or not ends or ends[0] != b"\xff\xd9" or at + ends.end() != len(data):
        raise ValueError("end")
    return size


def drawn(w, h, rgb, stopped):
    """A JPEG of these pixels, no larger than may be sent: {"width", "height", "data" (base64)}."""
    with Held(rgb, stopped) as held:
        for q in (3, 6, 10, 16, 24, 31):
            out, more, _ = held.run([FFMPEG, "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-i", "file:" + held.file, "-frames:v", "1", "-vf", "format=yuvj420p",
                                     "-c:v", "mjpeg", "-q:v", str(q), "-flags:v", "+bitexact", "-fflags", "+bitexact", "-map_metadata", "-1", "-f", "image2pipe", "pipe:1"], JPEG_MOST)
            if not more:
                break
    try:
        if more or jpeg_size(out) != (w, h):
            raise ValueError("size")
    except ValueError:
        raise x.Refused("It could not be drawn anew, so it is not sent.") from None
    return {"width": w, "height": h, "data": base64.b64encode(out).decode()}


def picture(held, kind):
    """The file's picture: (width, height, pixels), small enough to be sent, turned the way it is meant to be seen."""
    out, more, said = held.run([FFMPEG, "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-max_pixels", str(PIXELS_MOST), "-f", PICTURES[kind], "-i", "file:" + held.file, "-frames:v", "1", "-an", "-sn", "-dn",
                                "-vf", f"{FIT},{WHITE},format=rgb24", "-c:v", "ppm", "-f", "image2pipe", "pipe:1"], 3 * SIDE * SIDE + 100)
    if not out and re.search(r"Picture size \d+x\d+ (is invalid|exceeds)", said):
        raise x.Refused(f"It has more than {PIXELS_MOST // 1_000_000} million pixels, which is too many. Save a smaller one, and show that.")
    if more or not out:
        raise x.Refused(WHY["broken"])
    return pixels(out)


# ---- Documents ----

def pdf(held, most, sight):
    """A PDF's words, by page, or its pages as pictures where it has none."""
    if not os.access(MUTOOL, os.X_OK):
        raise x.Refused("This OSSys has nothing to read a PDF with: that is MuPDF, a part that is left out of it. Copy the words you want read, and paste them.")
    out, _, said = held.run([MUTOOL, "show", held.file, "trailer/Root/Pages/Count"], 1000)
    if "password" in said:
        raise x.Refused(WHY["password"])
    count = int(out) if re.fullmatch(rb"\s*\d{1,7}\s*", out) else 0
    out, more, said = held.run([MUTOOL, "draw", "-q", "-F", "txt", "-o", "-", held.file, f"1-{min(count, PAGES_MOST) or PAGES_MOST}"], 8 * most + 100_000)
    if "password" in said:
        raise x.Refused(WHY["password"])
    pages = [x.clean(p).strip() for p in out.decode("utf-8", "replace").split("\f")]
    if not more and len(pages) > 1 and not pages[-1]:
        pages.pop()
    if not out.strip() and not count:
        raise x.Refused(WHY["broken"])
    count = max(count, len(pages))
    words = sum(len("".join(p.split())) for p in pages)
    if words < SCANNED * len(pages):
        # (A title page alone has few words as well: its picture says as much.)
        if why := sight.unable():
            if not words:
                raise x.Refused(f"There are no words in it: its pages are pictures, as a scanner makes them. {why}")
        else:
            shown = min(SCAN_MOST, count, sight.pages)
            if shown < 1:
                raise x.Refused("There is no room left for it with this message.")
            made = []
            for n in range(1, shown + 1):
                got, over, _ = held.run([MUTOOL, "draw", "-q", "-c", "rgb", "-F", "ppm", "-w", str(SIDE - 1), "-h", str(SIDE - 1), "-o", "-", held.file, str(n)], 3 * SIDE * SIDE + 100)
                if over:
                    raise x.Refused(WHY["broken"])
                w, h, rgb = pixels(got)
                if w * h > AREA:
                    with Held(b"P6\n%d %d\n255\n" % (w, h) + rgb, held.stopped) as again:
                        got, _, _ = again.run([FFMPEG, "-v", "error", "-nostdin", "-f", "ppm_pipe", "-i", "file:" + again.file, "-frames:v", "1", "-vf", FIT + ",format=rgb24", "-c:v", "ppm", "-f", "image2pipe", "pipe:1"], 3 * SIDE * SIDE + 100)
                    w, h, rgb = pixels(got)
                made.append(drawn(w, h, rgb, held.stopped))
            return {"text": "", "pictures": made, "cut": shown < count, "part": f"{'page 1' if shown == 1 else f'pages 1 to {shown}'} of {count:,}, as {'a picture' if shown == 1 else 'pictures'}: it has {'no' if not words else 'next to no'} words in it"}
    text, last = "", 0
    for n, p in enumerate(pages, 1):
        if len(text) >= most:
            break
        text, last = text + f"[Page {n}]\n{p or '(No words: a picture, perhaps.)'}\n\n", n
    whole = last == count and len(text) <= most and not more
    part = f"{'page 1' if last == 1 else f'pages 1 to {last:,}'} of {count:,}{'' if len(text) <= most and not (more and last == len(pages)) else ', the last in part'}"
    return {"text": text[:most], "cut": not whole, "part": part}


OFFICE = {"text": ("", ""), "spreadsheet": ("sheet", "sheets"), "slides": ("slide", "slides")}


def office(held, most):
    """An office document's words and tables."""
    out, more, _ = held.run(["/bin/python", "-I", "-S", "-B", "/usr/libexec/angus-read.py", held.file, str(most)], 4 * most + 1000)
    first, _, text = out.partition(b"\n")
    try:
        said = json.loads(first)
        error, kind, cut = said.get("error"), said.get("kind"), said.get("cut") is True or more
        count, given = (min(10_000_000, max(0, int(said.get(k) or 0))) for k in ("count", "given"))
    except (ValueError, AttributeError, TypeError, RecursionError):
        error, kind = "broken", ""
    if error or kind not in OFFICE:
        raise x.Refused(WHY.get(error, WHY["broken"]) if isinstance(error, str) else WHY["broken"])
    one, many = OFFICE[kind]
    return {"text": text.decode("utf-8", "replace"), "cut": cut, "part": f"{f'{one} 1' if given == 1 else f'{many} 1 to {given:,}'} of {count:,}{', the last in part' if cut else ''}" if one and given else ""}


def sound(jpeg):
    """A JPEG the page made of a window (ADR 0190), as `drawn` gives one of a file. Raises Refused for one with anything in it but what draws it."""
    try:
        w, h = jpeg_size(jpeg)
        if len(jpeg) > JPEG_MOST or max(w, h) > SIDE:
            raise ValueError("size")
    except ValueError:
        raise x.Refused("The picture of that window was not made as it should be, so it is not sent.") from None
    return {"width": w, "height": h, "data": base64.b64encode(jpeg).decode()}


def sight(model, room, left):
    """Whether a picture of a window can be given to `model`, or why not, in the page's word for it (consent.wit), known before the user points: by the
    largest there may be, so that none is agreed to and then not sent."""
    try:
        if model.pictureless():
            return "takes-none"
    except a.Failure:
        return "unknown"
    if room < WEIGHT:
        return "no-room"
    over = left()
    return "over-limit" if over is not None and max(model.picture_tokens(*size) for size in ((1072, 1072), (SIDE, AREA // SIDE))) > over else "takes"


class Sight:
    """What there is to see pictures with: the model that answers. `room`: the characters left with this message, or in this answer; `left()`: the tokens left of
    today's limit, or None where there is none."""

    def __init__(self, model, room, left=lambda: None):
        self.model, self.left, self.pages = model, left, room // WEIGHT

    def unable(self):
        """Why it is not given pictures, in words; "" if it may be. (The provider's list of models is asked for, once.)"""
        try:
            return self.model.pictureless()
        except a.Failure as e:
            return f"Whether this model takes pictures could not be found out. {e}"


WEIGHT = 6_300      # what a picture counts for beside the characters of a message, whatever its size: four for each of the tokens the largest has


_last = {}      # the last file read, so that it is not read again once the user has said yes to it


def read(fd, size, kind, most, sight, stopped=lambda: False):
    """The words or pictures of a file: {"text", "cut", "part" (how much of it, in words), "pictures"}. Raises Refused."""
    if kind == "old":
        raise x.Refused("It is in an old format of Microsoft's (doc, xls, ppt), or has a password. Save it as docx, xlsx or pptx, without a password, and show that.")
    if kind == "photo":
        raise x.Refused("Angus cannot read this kind of picture (HEIC or AVIF). Save it as a JPEG, and show that.")
    if size > FILE_MOST:
        raise x.Refused(f"It is larger than {FILE_MOST // 1_000_000} MB.")
    if kind in PICTURES:
        if why := sight.unable():
            raise x.Refused(f"It is a picture. {why}")
        if sight.pages < 1:
            raise x.Refused("There is no room left for it with this message.")
    try:
        with os.fdopen(os.dup(fd), "rb") as f:
            f.seek(0)
            data = f.read(FILE_MOST + 1)
    except OSError as e:
        raise x.Refused(f"It could not be read: {e.strerror or e}.") from None
    key = hashlib.sha256(data).digest(), most, sight.pages, sight.model.name
    if key not in _last:
        with Held(data, stopped) as held:
            if kind in PICTURES:
                got = {"text": "", "cut": False, "part": "", "pictures": [drawn(*picture(held, kind), stopped)]}
            else:
                got = pdf(held, most, sight) if kind == "pdf" else office(held, most)
        _last.clear()
        _last[key] = got
    got = _last[key]
    left, tokens = sight.left(), sum(sight.model.picture_tokens(p["width"], p["height"]) for p in got.get("pictures") or ())
    if left is not None and tokens > left:
        raise x.Refused(f"By the count for this model it is about {tokens:,} tokens, and {max(0, left):,} are left of today's limit. The limit is in Configure, Angus.")
    return dict(got)
