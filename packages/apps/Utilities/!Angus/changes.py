"""What Angus changes, once the user has said so, and how it is put back (ADR 0171): files, and a few settings.

  target       whether a file may be made or changed at all, and what is there now
  later        what may run a file, or act by it, afterwards: such a change is asked about whatever the user chose, but for a program's own file where the user chose never to be asked
  difference   the whole difference, a line each, as the page's question shows it; refused if nobody could judge it
  put          writes a file so that a write that fails leaves the old one whole
  Kept         the old contents, in HOME/kept, 30 days and 100 MB of them at most; `put_back`
  SETTINGS     the settings Angus may change, and nothing else of the desktop's options

A path here has come from a model: `target` looks at it first, each time, and again when something is put back.
"""

import difflib
import errno
import fnmatch
import hashlib
import json
import os
import re
import secrets
import stat
import time

import actions as x     # (which takes this in too: nothing of it is used before both are there)
import anguslib as a
import commands

FILE_MOST = 256 * 1024      # bytes of a file that may be changed
SHOWN_MOST = 12_000         # characters of a difference that one person can be asked to judge
LINES_MOST = 300            # its lines
KEEP_DAYS = 30
KEEP_MOST = 100_000_000     # bytes of old contents
HOME = "/home/"
# The home folder's own places that are never written: the desktop's settings (among them what programs are confined),
# and sessions and documents kept.
OURS = ("!boot/choices", "!boot/profiles", "!boot/snapshots", "!boot/recovery", ".local/share/angus")
# Kinds of file that nothing runs and no program is told what to do by. Any other is asked about, whatever was chosen.
PLAIN = ("txt", "text", "md", "markdown", "csv", "tsv", "log", "rst", "srt")
ACTS = ("cmakelists.txt", "requirements*.txt", "constraints*.txt")
SCRIPTS = ("sh", "bash", "zsh", "py", "pyw", "js", "mjs", "cjs", "ts", "pl", "pm", "rb", "lua", "php", "awk", "sed", "tcl", "bat", "cmd", "ps1", "r", "obey", "wasm")


# ---- What may be written ----

def inside(path):
    """The parts of a path below /home, as filing systems that take no notice of case or of a dot at a name's end have them."""
    return [p.casefold().rstrip(". ") or p for p in path[len(HOME):].split("/")]


def read(path):
    """What is in a file now, or None if there is none. Raises OSError; Refused for what is no ordinary file of one name."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise x.Refused("It is a folder, not a file." if stat.S_ISDIR(st.st_mode) else "It is not an ordinary file.")
        if st.st_nlink > 1:
            raise x.Refused("The file has another name elsewhere, which a change would part from this one.")
        if st.st_size > FILE_MOST:
            raise x.Refused(f"It is too large: Angus changes files of up to {FILE_MOST // 1024} KB.")
        return f.read(FILE_MOST + 1)


def target(path):
    """What is at a path Angus may write (its bytes, or None), and its mode. Raises Refused."""
    there = x.plain(path, writing=True)
    if not path.startswith(HOME):
        raise x.Refused("Angus makes and changes files in your home folder alone.")
    parts = "/".join(inside(path))
    if any(parts == o or parts.startswith(o + "/") for o in OURS):
        raise x.Refused("Angus never changes this: its own files, OSSys's settings and what OSSys keeps for you are there.")
    if not there:
        return None, 0o644
    try:
        return read(path), stat.S_IMODE(os.lstat(path).st_mode)
    except OSError as e:
        raise x.unread(e) from None


def later(path, *contents, mode=0):
    """What may run this file, or do what it says, by the page's word for it; "no" if nothing would."""
    parts, name = inside(path), inside(path)[-1]
    if "crontab" in name or "cron" in parts:
        return "schedule"
    if any(p.endswith(".git") for p in parts):
        return "git"
    if any(p.startswith(".") or p == "!boot" for p in parts):
        return "start"
    if any(p.startswith("!") for p in parts):
        return "application"
    ext = os.path.splitext(name)[1][1:]
    if ext in SCRIPTS or mode & 0o111 or any(c and c.lstrip(b"\xef\xbb\xbf").startswith(b"#!") for c in contents):
        return "script"
    return "other" if ext not in PLAIN or any(fnmatch.fnmatchcase(name, p) for p in ACTS) else "no"


# ---- Text ----

class Text:
    """A file's bytes as text that can be given back as it was: UTF-8, its mark and its line ends (all one kind) kept."""

    def __init__(self, data):
        self.mark = b"\xef\xbb\xbf" if data and data.startswith(b"\xef\xbb\xbf") else b""
        data = (data or b"")[len(self.mark):]
        if b"\0" in data or data.startswith(x.NOT_TEXT):
            raise x.Refused("It is not text, and Angus changes text files only.")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise x.Refused("Its letters are not in UTF-8: writing it again would change more than you were shown.") from None
        self.dos = "\r\n" in text and text.count("\r\n") == text.count("\n")
        self.text = text.replace("\r\n", "\n") if self.dos else text

    def back(self, text):
        """`text` as this file's bytes. Raises Refused."""
        if self.dos:
            text = text.replace("\r\n", "\n").replace("\n", "\r\n")
        try:
            data = self.mark + text.encode("utf-8")
        except UnicodeEncodeError:
            raise x.Refused("What the model wrote is not text.") from None
        if b"\0" in data or len(data) > FILE_MOST:
            raise x.Refused(f"What the model wrote is too long, or not text: Angus writes files of up to {FILE_MOST // 1024} KB.")
        return data


LONG = "The change is too long to be judged by looking at it. Ask for a smaller part at a time."


def difference(old, new, seen=True):
    """The whole difference of two texts, and (how many lines go, how many come). "-" goes, "+" comes, " " stays, "@" where.
    `seen`: the model has been given the old text; if not, whether the difference is too long is told by the length of
    both alone, since anything else would tell it what is in there. Raises Refused."""
    if not seen and (len(old) + len(new) > SHOWN_MOST or old.count("\n") + new.count("\n") > LINES_MOST):
        raise x.Refused(LONG)
    # (A line with its end: that the last one has none is said on a line of its own, which no line of the file can look like.)
    was, now = (re.findall(r"[^\n]*\n|[^\n]+", t) for t in (old, new))
    first = 0
    while first < min(len(was), len(now)) and was[first] == now[first]:
        first += 1
    last = 0
    while last < min(len(was), len(now)) - first and was[-1 - last] == now[-1 - last]:
        last += 1
    if len(was) + len(now) - 2 * (first + last) > 6_000:
        raise x.Refused(LONG)
    # (Two lines round each change, and only the middle compared.)
    start, end = max(0, first - 2), max(0, last - 2)
    was, now = was[start:len(was) - end], now[start:len(now) - end]
    out, goes, comes = [], 0, 0

    def put(sign, lines):
        for line in lines:
            out.append(sign + line.removesuffix("\n"))
            if not line.endswith("\n"):
                out.append("@ (no new line after this)")
    for group in difflib.SequenceMatcher(None, was, now).get_grouped_opcodes(2):
        out.append(f"@ line {start + group[0][1] + 1}")
        for tag, i1, i2, j1, j2 in group:
            if tag == "equal":
                put("  ", was[i1:i2])
                continue
            put("- ", was[i1:i2])
            put("+ ", now[j1:j2])
            goes, comes = goes + i2 - i1, comes + j2 - j1
    shown = "\n".join(out)
    if len(shown) > SHOWN_MOST or len(out) > LINES_MOST:
        raise x.Refused(LONG)
    return shown, goes, comes


# ---- Writing ----

CHANGED = "The file has changed since you were asked, so it was not touched."


def fill(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def put(path, data, mode, was):
    """Makes `data` the file's contents, which are `was` now (None: there is no file). By a new file beside it and a rename,
    so that a write that fails leaves the old one whole. Raises Refused (nothing was begun), or OSError: then the caller looks whether the file is as it was.

    The rename is made while the new file is still open where that can be done: in cloud storage a file still open has not
    been sent, so what is sent is one file in place of the old; one sent already would be moved there after the old was
    deleted, and a connection lost between the two would leave neither. In a folder of the computer it is the other way about: a file's contents are there only
    once it is closed, and the browser may not rename at all (EXDEV). There the file itself is written: the browser keeps the
    old contents until the new are all there."""
    part = os.path.join(os.path.dirname(path), f".angus-{secrets.token_hex(6)}.part")
    fd, moved = os.open(part, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), False

    def rename():
        if read(path) != was:
            raise x.Refused(CHANGED)
        try:
            os.rename(part, path)
            return True
        except OSError as e:
            if e.errno != errno.EXDEV:
                raise
            return False
    try:
        try:
            fill(fd, data)
            try:
                os.fchmod(fd, mode)
            except OSError:
                pass     # (a filing system without modes)
            if read(part) == data:
                moved = rename()
        finally:
            os.close(fd)
        if not moved:
            if read(part) != data:
                raise OSError(errno.EIO, "what was written could not be read back")
            moved = rename()
    finally:
        if not moved:
            try:
                os.unlink(part)
            except OSError:
                pass
    if moved:
        return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | (os.O_CREAT | os.O_EXCL if was is None else os.O_TRUNC), mode)
        try:
            fill(fd, data)
        finally:
            os.close(fd)
        if read(path) != data:
            raise OSError(errno.EIO, "what was written could not be read back")
    except (OSError, x.Refused) as e:
        # (Always an OSError from here: a write in place has begun, and what was kept is let go only if the file is seen to be whole.)
        try:
            restore(path, was, mode)
        except (OSError, x.Refused):
            pass
        raise OSError(getattr(e, "errno", None) or errno.EIO, getattr(e, "strerror", None) or str(e)) from None


def restore(path, was, mode):
    """After a write in place that failed: the old contents again, if they are not there."""
    if read(path) == was:
        return
    if was is None:
        return os.unlink(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    try:
        fill(fd, was)
    finally:
        os.close(fd)


# ---- Settings ----

def themes():
    """OSSys's own themes: {name: its style}."""
    found = {}
    for name in sorted(os.listdir("/usr/themes")):
        try:
            with open(f"/usr/themes/{name}/theme.json", "rb") as f:
                found[name] = "Modern" if json.loads(f.read(65536)).get("style") == "Modern" else "Classic"
        except (OSError, ValueError, AttributeError):
            pass
    return found


def backdrops():
    return ["None", *sorted(n[0].upper() + n[1:].replace("-", " ") for n, ext in map(os.path.splitext, os.listdir("/sys/backdrops")) if ext in (".svg", ".png", ".jpg"))]


ON = ("on", "off")
# Each: Configure's words for it, its option, what it may be, and what it is where nothing is stored ("": the theme's own).
# No other option: one can turn off what holds programs, or say where the network goes and where files are kept.
SETTINGS = {
    "theme": ("Theme", "desktop.theme", lambda: list(themes()), ""),
    "zoom": ("Zoom", "display.scale", lambda: ["100%", "125%", "150%", "200%"], "100%"),
    "backdrop": ("Backdrop", "pinboard.backdrop", backdrops, ""),
    "window_tabs": ("Tabs (windows can share a frame)", "windows.tabs", lambda: ON, ""),
    "workspaces": ("Workspaces", "desktop.workspaces", lambda: [str(n) for n in range(1, 10)], ""),
    "volume": ("Volume", "sound.volume", lambda: [str(n) for n in range(101)], "100"),
    "mute": ("Mute", "sound.mute", lambda: ON, "off"),
    "beep": ("Beep when an error occurs", "sound.beep", lambda: ON, "off"),
}


def setting(desk, name, value):
    """A change of a setting looked at: (its label, what it is, what it will be, {option: as stored now}, {option: to store}). Raises Refused."""
    if not isinstance(name, str) or name not in SETTINGS:
        raise x.Refused("That is not a setting Angus may change.")
    label, option, may, unset = SETTINGS[name]
    value = str(value) if type(value) is int else value
    if not isinstance(value, str) or value not in may():
        raise x.Refused(f"That is not something {label} can be.")
    new = {option: value}
    if name == "theme":
        # (A theme brings its ways of working, as when it is chosen in Configure: the style goes first.)
        new = {"desktop.style": themes()[value], option: value}
        unset = "Modern" if desk.option("desktop.style") == "Modern" else "Classic"     # (the style's own theme)
    old = {o: desk.option("stored." + o) for o in new}
    if old == new:
        raise x.Refused(f"{label} is {value} already.")
    return label, a.one_line(x.clean(old[option] or unset or desk.option(option) or "the theme's own"), 200), value, old, new


# ---- What is kept, and put back ----

ID = re.compile(r"\d{4}-\d\d-\d\d-\d{6}-[0-9a-f]{8}")


class Kept:
    """What was changed: a directory each in HOME/kept, named by its time, with `what.json` and the old contents, `old`."""

    def __init__(self, where=None):
        self.where, self.known = where or os.path.join(a.HOME, "kept"), None

    def all(self):
        """{id: what}, the oldest first. (Read once: nothing but Angus writes there.)"""
        if self.known is None:
            known = {}
            try:
                names = sorted(os.listdir(self.where))
            except OSError:
                names = []
            for name in names:
                try:
                    with open(os.path.join(self.where, name, "what.json"), encoding="utf-8") as f:
                        what = json.load(f)
                    if ID.fullmatch(name) and isinstance(what, dict):
                        known[name] = what
                except (OSError, ValueError):
                    pass
            self.known = known
        return self.known

    def get(self, key):
        return self.all().get(key) if isinstance(key, str) else None

    def write(self, key, name, data):
        """A file of an entry, read back to be sure of it. Raises OSError."""
        where = os.path.join(self.where, key, name)
        with open(os.open(where + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            f.write(data)
        with open(where + ".new", "rb") as f:
            if f.read() != data:
                raise OSError(errno.EIO, "the copy could not be read back")
        os.rename(where + ".new", where)

    def drop(self, key):
        where = os.path.join(self.where, key)
        try:
            for name in os.listdir(where):
                os.unlink(os.path.join(where, name))
            os.rmdir(where)
        except OSError:
            pass
        self.all().pop(key, None)

    def size(self):
        """(How many changes are kept, the bytes of their old contents.)"""
        sizes = [w.get("size", 0) for w in self.all().values()]
        return len(sizes), sum(n for n in sizes if type(n) is int)

    def drop_all(self):
        for key in list(self.all()):
            self.drop(key)

    def room(self, more):
        """The oldest go: those past their days, and those there is no room for."""
        before = time.strftime("%Y-%m-%d", time.localtime(time.time() - KEEP_DAYS * 86400))
        size = {k: w.get("size", 0) if type(w.get("size", 0)) is int else 0 for k, w in self.all().items()}
        for key in list(size):
            if key[:10] < before or sum(size.values()) + more > KEEP_MOST:
                self.drop(key)
                del size[key]

    def keep(self, what, old=None, more=(), size=0):
        """Keeps what is about to be changed. Its id. Raises Refused: then nothing is to be changed. `more`: other files of the
        entry, (name, contents) each, `size` bytes in all."""
        key = f"{time.strftime('%Y-%m-%d-%H%M%S')}-{secrets.token_hex(4)}"
        try:
            a.folder(a.HOME)
            a.folder(self.where)
            size += len(old or b"")
            self.room(size)
            os.mkdir(os.path.join(self.where, key), 0o700)
            what = {**what, "size": size}
            for name, data in more:
                self.write(key, name, data)
            if old is not None:
                self.write(key, "old", old)
            self.write(key, "what.json", json.dumps(what).encode())
        except OSError as e:
            self.drop(key)
            raise x.Refused(f"What is there now could not be kept ({e.strerror or e}), so nothing was changed.") from None
        self.all()[key] = what
        return key

    def change(self, path, old, new, mode):
        """Keeps a file's contents, then changes them (from `old`, None for no file). The entry's id. Raises Refused: nothing was changed."""
        key = self.keep({"path": path, "made": old is None, "mode": mode, "old": digest(old), "new": digest(new)}, old)
        try:
            put(path, new, mode, old)
        except (OSError, x.Refused) as e:
            whole = False
            try:
                whole = read(path) == old
            except (OSError, x.Refused):
                pass
            if isinstance(e, x.Refused) or whole:
                self.drop(key)
                raise e if isinstance(e, x.Refused) else x.Refused(f"It could not be written ({e.strerror or e}). The file is as it was.") from None
            raise x.Refused(f"It could not be written ({e.strerror or e}), and the file may be damaged. What was in it is kept, whole, as {self.where}/{key}/old.") from None
        return key

    def set(self, desk, label, old, new):
        """Keeps settings as they are stored (`old`), then stores `new`. The entry's id."""
        key = self.keep({"setting": label, "was": old, "now": new})
        for option, value in new.items():
            desk.set_option(option, value)
        return key

    def command(self, line, before, changed):
        """Keeps what a command changed (commands.Before): the old contents of those files, and what is there now. The entry's id. Raises Refused."""
        olds = {p: f"old-{n}" for n, (p, was, _) in enumerate(changed) if was and was[0] == "file"}
        size = sum(os.path.getsize(before.copies[p]) for p in olds)
        return self.keep({"command": line, "folder": before.folder, "changed": changed, "olds": olds}, more=((name, before.old(p)) for p, name in olds.items()), size=size)

    def may(self, key):
        """Whether there is something to put back: "yes", "back" (it was), or "" (kept no longer)."""
        what = self.get(key)
        return "" if what is None else "back" if what.get("back") else "yes"

    def put_back(self, desk, key):
        """Undoes a change: only if what was changed is as Angus left it. What was done, in words. Raises Refused."""
        what = self.get(key)
        if what is None:
            raise x.Refused("It is no longer kept: old contents are kept for 30 days, and 100 MB of them.")
        if what.get("back"):
            raise x.Refused("It has been put back already.")
        try:
            said = self.setting_back(desk, what) if "setting" in what else self.command_back(key, what) if "command" in what else self.file_back(key, what)
            what = {**what, "back": True}
            self.all()[key] = what
            self.write(key, "what.json", json.dumps(what).encode())
        except OSError as e:
            raise x.Refused(f"It could not be put back ({e.strerror or e}).") from None
        return said

    def file_back(self, key, what):
        path = what.get("path")
        now, _ = target(path)
        if now is None:
            raise x.Refused("The file is no longer there" + ("." if what.get("made") else f", so nothing was put back. What was in it is kept as {self.where}/{key}/old."))
        if digest(now) != what.get("new"):
            raise x.Refused("The file has changed since Angus wrote it, so it was not put back: that would undo what was done after." +
                            ("" if what.get("made") else f" What was in it before is kept as {self.where}/{key}/old."))
        if what.get("made"):
            self.write(key, "new", now)
            if read(path) != now:
                raise x.Refused(CHANGED)
            os.unlink(path)
            return f"Took away {path}"
        with open(os.path.join(self.where, key, "old"), "rb") as f:
            old = f.read(FILE_MOST + 1)
        if digest(old) != what.get("old"):
            raise x.Refused("What was kept of it is damaged, so nothing was put back.")
        put(path, old, what["mode"] & 0o777 if type(what.get("mode")) is int else 0o644, now)
        return f"Put back {path}"

    def command_back(self, key, what):
        """What a command changed, all of it or nothing: only if each file is as the command left it (or is back already, after a try that failed half way)."""
        folder, changed, olds = what.get("folder"), what.get("changed"), what.get("olds")
        damaged = x.Refused("What was kept of it is damaged, so nothing was put back.")
        if not isinstance(changed, list) or not isinstance(olds, dict) or not all(isinstance(c, list) and len(c) == 3 and isinstance(c[0], str) for c in changed):
            raise damaged
        x.plain(folder)
        if not folder.startswith(HOME):
            raise damaged
        todo = []
        for p, was, now in changed:
            path = os.path.join(folder, p)
            if os.path.isabs(p) or os.path.normpath(p) != p or p.split("/")[0] in ("..", "."):
                raise damaged
            here = commands.is_now(path) if os.path.realpath(os.path.dirname(path)) == os.path.dirname(path) else ["other"]
            if here == was:
                continue
            # (Its folder may have gone with it, or come back since.)
            if here != now:
                raise x.Refused(f"{a.one_line(x.clean(path), 300)} has changed since the command ended, so nothing was put back: that would undo what was done after. The old contents are kept in {self.where}/{key}.")
            old = None
            if was and was[0] == "file":
                with open(os.path.join(self.where, key, os.path.basename(str(olds.get(p)))), "rb") as f:
                    old = f.read()
                if digest(old) != was[2]:
                    raise damaged
            elif was and (was[0] not in ("link", "folder") or was[:2] == ["link", None]):
                raise x.Refused(f"{a.one_line(x.clean(path), 300)} was no ordinary file, and cannot be put back.")
            todo.append((path, was, here, old))
        # What came goes, the deepest first; then what went comes back, the folders before what is in them.
        for path, was, here, _ in sorted(todo, key=lambda t: t[0], reverse=True):
            if here == ["folder"]:
                try:
                    os.rmdir(path)
                except OSError as e:
                    if was is not None or e.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                        raise     # (a folder made, with something of somebody else's in it now, stays)
            elif here is not None and (was is None or was[0] != "file" or here[0] != "file"):
                os.unlink(path)
        for path, was, here, old in sorted(todo, key=lambda t: t[0]):
            if was is None:
                continue
            if was[0] == "folder":
                os.mkdir(path)
            elif was[0] == "link":
                os.symlink(was[1], path)
            else:
                part = os.path.join(os.path.dirname(path), f".angus-{secrets.token_hex(6)}.part")
                fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                try:
                    try:
                        fill(fd, old)
                        try:
                            os.fchmod(fd, was[1] & 0o777)
                        except OSError:
                            pass
                    finally:
                        os.close(fd)
                    try:
                        os.rename(part, path)
                    except OSError as e:
                        if e.errno != errno.EXDEV:
                            raise
                        with open(path, "wb") as f:     # (a folder of the computer: `put` says why)
                            f.write(old)
                finally:
                    if os.path.lexists(part):
                        os.unlink(part)
        return f"Put back {len(todo)} change{'' if len(todo) == 1 else 's'} in {folder}"

    def setting_back(self, desk, what):
        # (Kept in a file, so looked at as if it were anybody's: only the options of SETTINGS are ever stored.)
        ours, was, now = {"desktop.style", *(o for _, o, _, _ in SETTINGS.values())}, what.get("was"), what.get("now")
        if not isinstance(was, dict) or not isinstance(now, dict) or set(was) != set(now) or not set(was) <= ours or not all(isinstance(v, str) for v in was.values()):
            raise x.Refused("What was kept of it is damaged, so nothing was put back.")
        if any(desk.option("stored." + o) != v for o, v in now.items()):
            raise x.Refused("The setting has been changed since, so it was not put back.")
        for option, value in was.items():
            desk.set_option(option, value)
        return f"Put back {a.one_line(str(what['setting']), 80)}"


def digest(data):
    return None if data is None else hashlib.sha256(data).hexdigest()
