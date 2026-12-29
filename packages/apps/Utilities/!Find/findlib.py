"""Find's walk and matching: no window here, so it can be run and timed by itself.

    python findlib.py [-c] <directory> <text>      prints what Find would list (-c: contents too)

A search is of one directory and what is below it. Links are named but never followed, and a
directory where other storage is mounted is not entered but noted (Tally.apart), so a search stays
in the tree, and on the storage, it was asked for; the window offers to search those noted next. Names are matched without regard to case: the
text anywhere in the name, or, with a * or ? in it, as a pattern the whole name must fit. Contents
are plain text, also without regard to case: a file with a zero byte in its first 8 KiB is taken
for binary and skipped, as is one over 16 MiB, and both are counted.
"""

import os
import re
import sys

LOOK = 8192                 # a zero byte in this much of a file's start: binary
MOST = 16 * 1024 * 1024     # a larger file's contents are not read
PIECE = 1024 * 1024         # read this much at a time, looking between for a Stop
LINE = 100                  # a matching line is shown shortened to about this many characters
LINES = 20                  # at most this many lines of one file are listed


class Stopped(Exception):
    """The search was told to stop."""


class Tally:
    """What a search has looked at so far, and what it passed over."""

    def __init__(self):
        self.files = self.directories = self.found = 0
        self.binary = self.large = self.unread = 0
        self.apart = []     # the directories where storage is mounted that were not entered
        self.bytes = 0      # of contents read (or, for count(), that would be)

    def skipped(self):
        """What was passed over, in words ("" for nothing)."""
        parts = [f"{n:,} {word}" for n, word in ((self.binary, "binary"), (self.large, "over 16 MB"), (self.unread, "could not be read")) if n]
        said = f"{sum((self.binary, self.large, self.unread)):,} skipped: {', '.join(parts)}" if parts else ""
        if self.apart:
            said += f"{'; ' if said else ''}{len(self.apart):,} mounted folder{'' if len(self.apart) == 1 else 's'} not entered"
        return said


def name_test(text):
    """A function saying whether a file's name matches what was typed."""
    if "*" in text or "?" in text:
        pattern = "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in text)
        return re.compile(pattern, re.IGNORECASE | re.DOTALL).fullmatch
    low = text.lower()
    return lambda name: low in name.lower()


def mounts():
    """The directories where storage is mounted, as /proc/mounts lists them."""
    try:
        with open("/proc/mounts", encoding="utf-8", errors="replace") as f:
            return {line.split(" ")[1].replace("\\040", " ") for line in f if line.count(" ") >= 2}
    except OSError:
        return set()


def searchable(path):
    """Whether a mounted directory holds files to search: not the system's own views of itself."""
    return path not in ("/dev", "/proc") and not path.startswith(("/dev/", "/proc/"))


def walk(top, tally, stop):
    """Every entry below `top`, a directory at a time in name order, as (path, DirEntry) pairs."""
    apart = mounts()
    waiting = [top]
    while waiting:
        here = waiting.pop()
        try:
            with os.scandir(here) as listing:
                entries = sorted(listing, key=lambda e: e.name.lower())
        except OSError:
            tally.unread += 1
            continue
        tally.directories += 1
        below = []
        for entry in entries:
            if stop():
                raise Stopped
            path = os.path.join(here, entry.name)
            try:
                directory = entry.is_dir(follow_symlinks=False)
            except OSError:
                directory = False
            if directory and path in apart:
                tally.apart.append(path)
                continue
            if directory:
                below.append(path)
            else:
                tally.files += 1
            yield path, entry, directory
        waiting.extend(reversed(below))


def shortened(before, rest, length):
    """A line of a file, given as what is before the match and what is from it on, cut to about LINE characters
    with the match (`length` characters) in it."""
    before, rest = before.lstrip(), rest.rstrip()
    lead = max(20, LINE - length - 40)
    if len(before) > lead:
        before = "..." + before[-lead:]
    text = (before + rest).replace("\t", " ")
    return text if len(text) <= LINE + 3 else text[:LINE] + "..."


def lines_with(data, text):
    """The lines of `data` (bytes) holding `text` (lower case), as (line number, the line shortened): at most LINES."""
    out = []
    if not text.isascii():
        # (Case beyond ASCII is folded as text, a line at a time: bytes.lower() would not.)
        for number, line in enumerate(data.decode("utf-8", "replace").split("\n"), 1):
            at = line.lower().find(text)
            if at >= 0:
                out.append((number, shortened(line[:at], line[at:], len(text))))
                if len(out) == LINES:
                    break
        return out
    needle, low = text.encode(), data.lower()
    at, line, counted = low.find(needle), 1, 0
    while at >= 0 and len(out) < LINES:
        line += low.count(b"\n", counted, at)
        counted = at
        start = low.rfind(b"\n", 0, at) + 1
        end = low.find(b"\n", at)
        end = len(low) if end < 0 else end
        out.append((line, shortened(data[start:at].decode("utf-8", "replace"), data[at:end].decode("utf-8", "replace"), len(needle))))
        at = low.find(needle, end)
    return out


def contents(path, tally, stop):
    """A file's contents if they are to be searched, else None (binary, too large, not a plain file, unreadable)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        tally.unread += 1
        return None
    try:
        size = os.fstat(fd).st_size
        if size > MOST:
            tally.large += 1
            return None
        pieces, have = [], 0
        while have <= MOST:
            piece = os.read(fd, LOOK if not pieces else PIECE)
            if not piece:
                break
            if not pieces and b"\0" in piece:
                tally.binary += 1
                return None
            pieces.append(piece)
            have += len(piece)
            if stop():
                raise Stopped
        tally.bytes += have
        return b"".join(pieces)
    except OSError:
        tally.unread += 1
        return None
    finally:
        os.close(fd)


def search(top, text, inside, tally, stop=lambda: False):
    """What matches below `top`: (path, directory, line number, line) for each, the line number 0 for a name that
    matches. With `inside`, each file's contents are searched too. Raises Stopped when stop() says so."""
    fits = name_test(text)
    low = text.lower()
    for path, entry, directory in walk(top, tally, stop):
        if fits(entry.name):
            tally.found += 1
            yield path, directory, 0, ""
        if not inside or directory or not entry.is_file(follow_symlinks=False):
            continue
        data = contents(path, tally, stop)
        if data is None:
            continue
        for number, line in lines_with(data, low):
            tally.found += 1
            yield path, False, number, line


def count(top, tally, stop=lambda: False):
    """What a search of contents below `top` would read: the files in tally.files and their bytes in tally.bytes
    (those over 16 MiB are not read, and not counted). Only the directories are read."""
    for _path, entry, directory in walk(top, tally, stop):
        if directory:
            continue
        tally.files -= 1
        try:
            if not entry.is_file(follow_symlinks=False):
                continue
            size = entry.stat(follow_symlinks=False).st_size
        except OSError:
            continue
        if size > MOST:
            tally.large += 1
        else:
            tally.files += 1
            tally.bytes += size


def megabytes(n):
    """A count of bytes in words."""
    return f"{n:,} bytes" if n < 1024 else f"{n / 1024:.0f} KB" if n < 1024 * 1024 else f"{n / 1024 / 1024:,.1f} MB"


if __name__ == "__main__":
    args = sys.argv[1:]
    inside = args[:1] == ["-c"]
    if len(args) - inside != 2:
        sys.exit("usage: findlib.py [-c] <directory> <text>")
    tally = Tally()
    for path, _directory, number, line in search(os.path.realpath(args[-2]), args[-1], inside, tally):
        print(f"{path}:{number}: {line}" if number else path)
    print(f"{tally.found:,} found in {tally.files:,} files. {tally.skipped()}".rstrip(), file=sys.stderr)
