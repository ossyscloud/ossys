#!/bin/python
"""!Find: searches the files of a directory and below, by name or by name and contents.

    /apps/Utilities/!Find/!Run [directory [text]]      (or Find on a directory viewer's menu in the Filer)

Its window has, along the top, what to find, a choice of Names or Names and contents, the
directory to search (type it, or drag a directory onto the window from a viewer) and Search,
which is Stop while a search runs. What is found is listed below as it is found: its path from
the directory searched, and for a line of a file its number and the line. A double-click opens
what was found, as a double-click in a viewer opens a document; the menu button on it has Open
and Open its directory (and Help, the page /apps/Docs/Find.html). A found file can be dragged to
a viewer or to an application, as from the Filer.

Nothing is indexed and nothing runs before Search is pressed: the search reads the directories
then, in a thread of its own, and is forgotten when the window closes. Where the directory is
kept outside this browser (a /home in Dropbox, Google Drive, OneDrive or a bucket, a host or SSH
folder), searching contents would fetch every file: Find first counts them, says how many files
and how much it would read, and waits for Go ahead. Searching names only lists directories, and
just runs. A search does not enter a directory where other storage is mounted; when it has finished
and passed some, a button offers to search those as well, adding to what is listed (and asking
first in the same way where their contents would be fetched). The walk and the matching, and their rules, are findlib.py's.
"""

import os
import socket
import subprocess
import sys
import threading
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import findlib  # noqa: E402
from ossys import wimp  # noqa: E402

NAMES, INSIDE = "Names", "Names and contents"
SHOWN = 1000        # at most this many are listed (all are counted)
EVERY = 0.25        # the list is brought up to date this often while a search runs
# Types the Filer opens as text whatever claims them (its own list).
TEXT = ("txt", "md", "c", "h", "sh", "json", "toml", "cfg", "log", "")
KEPT = {"dropbox": "Dropbox", "gdrive": "Google Drive", "onedrive": "OneDrive", "s3": "the bucket", "folder": "the host folder", "ssh": "the SSH server"}
HELP = ("This is Find. Type what to look for, choose Names or Names and contents, and press Search. "
        "Double-click what is found to open it; the menu button has Open its directory, and Help.")
PAGE = "/apps/Docs/Find.html"
_started = []


def start(argv, cwd):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    _started[:] = [p for p in _started if p.poll() is None]
    _started.append(subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))


def filer(*words):
    """Does one `filer` command, over the Filer's socket as the command does. Returns the lines it printed."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect("\0ossys-filer")
        s.sendall(("\t".join(("-",) + words) + "\n").encode())
        reply = b""
        while piece := s.recv(65536):
            reply += piece
    head, _, rest = reply.decode(errors="replace").partition("\n")
    if head != "ok":
        raise OSError(head.removeprefix("error ") or "the Filer did not answer")
    return rest.splitlines()


def kept_in(path):
    """Where a directory's files are kept if not in this browser ("Dropbox", "the host folder"...), else "".
    From what the storage publishes: system.home for /home, and the list of further folders."""
    places = {"/home": wimp.get_option("system.home").split(" ")[0] or "memory"}
    for line in wimp.get_option("storage.folders").split("\n"):
        words = line.split("\t")
        if len(words) >= 2 and words[0].startswith("/") and words[5:6] != ["off"]:
            places[words[0]] = words[1]
    # (The folder nearest above the path is the one it is in.)
    while path not in places and path != "/":
        path = os.path.dirname(path)
    return KEPT.get(places.get(path, "memory"), "")


def sprite_of(path, directory):
    name = os.path.basename(path)
    if directory:
        return name.lower() if name.startswith("!") else "directory"
    return "file_" + (os.path.splitext(name)[1][1:].lower() or "txt")


class Find:
    def __init__(self, directory, text):
        self.window = wimp.create_icons("Find")
        self.id = self.window.id()
        self.window.set_layout("full")
        self.window.set_help(HELP)
        self.text, self.what, self.directory = text, NAMES, directory
        self.state = "idle"             # idle, counting (before asking), asking (Go ahead?), searching
        self.run = 0                    # each search has a number: a stopped one's thread sees it is not this
        self.lock = threading.Lock()
        self.found, self.shown = [], 0  # (path, directory, line number, line); how many of them the window shows
        self.tally, self.top, self.ended, self.box, self.place, self.asked = findlib.Tally(), directory, None, None, "", None
        self.tops, self.sought = [directory], ("", False)   # what the search looks in, and for: (text, contents too)
        self.apart = []                 # the mounted folders a finished search passed, which the button offers
        self.kept = findlib.Tally()     # what the search had looked at, while a count is made for those folders
        self.bar()
        self.window.set_status("Type what to find and press Search.")
        if text:
            self.search()

    # ---- the window ----

    def bar(self):
        busy = self.state in ("counting", "searching")
        controls = [{"kind": "field", "name": "text", "label": "Find", "value": self.text},
                    {"kind": "choice", "name": "what", "label": "", "value": self.what, "options": [NAMES, INSIDE]},
                    {"kind": "field", "name": "in", "label": "In", "value": self.directory}]
        if self.state == "asking":
            controls.append({"kind": "button", "name": "cancel", "label": "Cancel"})
        controls.append({"kind": "button", "name": "go", "label": "Stop" if busy else "Go ahead" if self.state == "asking" else "Search"})
        if self.state == "idle" and self.apart:
            one = os.path.relpath(self.apart[0], self.top)
            controls.append({"kind": "button", "name": "more", "label": f"Search {one} too" if len(self.apart) == 1 and len(one) <= 24
                             else f"Search {len(self.apart)} mounted folder{'' if len(self.apart) == 1 else 's'} too"})
        wimp.set_toolbar(self.window, controls)

    def read_bar(self):
        values = dict(self.window.get_values())
        self.text, self.what = values.get("text", self.text), values.get("what", self.what)
        self.directory = values.get("in", self.directory).strip() or "/"

    def be(self, state, status):
        self.read_bar()
        self.state = state
        self.bar()
        self.window.set_status(status)

    def say(self, message):
        self.box = wimp.create_box("Message from Find", message, None, ["OK"])

    def list(self):
        """Brings the list up to date with what has been found."""
        with self.lock:
            found = self.found[:SHOWN]
        if len(found) == self.shown:
            return
        self.shown = len(found)
        lead = len(self.top.rstrip("/")) + 1
        self.window.set_items([{"name": path[lead:], "sprite": sprite_of(path, directory), "data": path,
                                "detail": f"line {number}: {line}" if number else "directory" if directory else "", "x": 0, "y": 0}
                               for path, directory, number, line in found])

    def progress(self, done=""):
        t = self.tally
        said = f"{t.found:,} found in {t.files:,} file{'' if t.files == 1 else 's'}"
        if t.found > SHOWN:
            said += f" (the first {SHOWN:,} are listed)"
        skipped = t.skipped()
        return f"{done or 'Searching'}: {said}{'; ' + skipped if skipped else ''}."

    # ---- a search ----

    def press(self):
        """Search, Stop or Go ahead."""
        if self.state in ("counting", "searching"):
            self.run += 1
            self.list()
            if self.state == "counting":
                return self.unasked("Stopped.")
            return self.be("idle", self.progress("Stopped"))
        if self.state == "asking":
            self.read_bar()
            # (Go ahead is for what was counted: a directory or choice changed since is counted afresh, and so is
            # another text where the folders were to be added to what the first found.)
            if (self.directory, self.what) == self.asked and (self.text == self.sought[0] or not self.adding()):
                self.sought = (self.text, self.sought[1])
                return self.begin(self.search_thread, "searching", "Searching...", self.kept)
        self.search()

    def search(self):
        self.read_bar()
        if not self.text:
            return self.window.set_status("Type what to find first.")
        top = os.path.realpath(os.path.expanduser(self.directory))
        if not os.path.isdir(top):
            return self.window.set_status(f"'{self.directory}' is not a directory.")
        self.top, self.found, self.shown = top, [], -1
        self.list()
        self.window.set_title(f"Find: {top}")
        self.sought = (self.text, self.what == INSIDE)
        self.look([top], findlib.Tally())

    def more(self):
        """Searches the mounted folders the search passed, for the same thing, adding to what is listed."""
        self.read_bar()
        tops, self.tally.apart = self.apart, [p for p in self.tally.apart if p not in self.apart]
        self.look(tops, self.tally)

    def adding(self):
        """Whether what is being searched is mounted folders a finished search passed."""
        return self.tops != [self.top]

    def unasked(self, status):
        """A count stopped, or its question answered no: folders that were offered are offered again."""
        if self.adding():
            self.apart, self.tally = self.tops, self.kept
        self.be("idle", status)

    def look(self, tops, tally):
        """Searches `tops`, going on with `tally`; where their contents are kept elsewhere, counts first, and asks."""
        self.tops, self.kept, self.apart = tops, tally, []
        places = sorted({kept_in(top) for top in tops} - {""}) if self.sought[1] else []
        if places:
            self.place, self.asked = " and ".join(places), (self.directory, self.what)
            return self.begin(self.count_thread, "counting", f"Counting what a search of contents would read from {self.place}...", findlib.Tally())
        self.begin(self.search_thread, "searching", "Searching...", tally)

    def begin(self, target, state, status, tally):
        self.run += 1
        self.tally, self.ended = tally, None
        self.be(state, status)
        self.updated = time.monotonic()
        threading.Thread(target=target, args=(self.run, self.tops, *self.sought, tally), daemon=True).start()

    def search_thread(self, run, tops, text, inside, tally):
        stop = lambda: self.run != run  # noqa: E731
        try:
            for hit in (hit for top in tops for hit in findlib.search(top, text, inside, tally, stop)):
                with self.lock:
                    if stop():
                        return
                    self.found.append(hit)
        except findlib.Stopped:
            return
        except Exception as e:  # noqa: BLE001 (whatever went wrong is said in the window, not lost with the thread)
            self.ended = (run, f"The search failed: {e}")
            return
        self.ended = (run, "")

    def count_thread(self, run, tops, _text, _inside, tally):
        try:
            for top in tops:
                if kept_in(top):
                    findlib.count(top, tally, lambda: self.run != run)
        except findlib.Stopped:
            return
        except Exception as e:  # noqa: BLE001
            self.ended = (run, f"The count failed: {e}")
            return
        self.ended = (run, "")

    def tick(self):
        """While a search runs: the list and the status line kept up, and its end noticed."""
        ended = self.ended
        if ended and ended[0] == self.run:
            self.ended = None
            if ended[1]:
                self.be("idle", ended[1])
            elif self.state == "counting":
                t = self.tally
                self.be("asking", f"A search of contents here would read {t.files:,} file{'' if t.files == 1 else 's'} ({findlib.megabytes(t.bytes)}) from "
                                  f"{self.place}, fetching those not already here. Go ahead?")
            else:
                self.list()
                self.apart = [path for path in self.tally.apart if findlib.searchable(path)]
                self.be("idle", self.progress("Finished"))
        elif self.state == "searching" and time.monotonic() - self.updated >= EVERY:
            self.list()
            self.window.set_status(self.progress())
            self.updated = time.monotonic()

    # ---- what was found ----

    def open(self, index, directory=False):
        """Opens what was found (or, with `directory`, shows the directory it is in)."""
        with self.lock:
            hit = self.found[index] if 0 <= index < min(len(self.found), SHOWN) else None
        if not hit:
            return
        path = hit[0]
        try:
            if directory or hit[1]:
                filer("open", os.path.dirname(path) if directory else path)
                return
            ext = os.path.splitext(path)[1][1:].lower()
            kind = "txt" if ext in TEXT else ext
            if self.hand(path, kind):
                return
            # Nothing opens the type: a file that reads as text is opened as text (a script is not run from here).
            with open(path, "rb") as f:
                text = b"\0" not in f.read(findlib.LOOK)
            if not (text and kind != "txt" and self.hand(path, "txt")):
                self.say(f"Nothing here opens '{os.path.basename(path)}'. Open its directory (on the menu) shows where it is.")
        except OSError as e:
            self.say(f"Could not open '{os.path.basename(path)}': {e.strerror or e}.")

    def hand(self, path, kind):
        """Has a file opened as its type is: by a running program that claimed the type, else by the Filer's run
        action for it. False if there is neither."""
        if wimp.offer_file(path, kind):
            return True
        action = next((line.split("\t", 1)[1].split(" ") for line in filer("types") if line.split("\t", 1)[0] == kind), None)
        if not action:
            return False
        start(action + [path], os.path.dirname(path))
        return True

    def help(self):
        """The help page, in Browse."""
        try:
            self.hand(PAGE, "html")
        except OSError as e:
            self.say(f"Could not open {PAGE}: {e.strerror or e}.")

    def dropped(self, lines):
        """A directory dragged onto the window is the one to search (a file: the directory it is in)."""
        path = next((line for line in lines if line.startswith("/")), "")
        with self.lock:
            own = any(path == hit[0] for hit in self.found[:SHOWN])
        if not path or own:
            return
        self.read_bar()
        self.directory = path if os.path.isdir(path) else os.path.dirname(path)
        self.bar()

    def main(self):
        menu_on = -1
        while True:
            e = wimp.poll(100 if self.state in ("counting", "searching") else -1)
            kind = e["kind"]
            if kind == "window-closed" and e["target"] == self.id:
                self.run += 1
                return
            if kind == "quit-request":
                wimp.answer_quit(True)
                return
            if kind == "form-button" and e["target"] == self.id:
                if e["text"] == "cancel":
                    self.unasked("Not searched.")
                elif e["text"] == "more" and self.apart:
                    self.more()
                elif e["text"] == "go" or self.state == "idle":
                    self.press()
            elif kind == "item-open" and e["target"] == self.id:
                self.open(e["index"])
            elif kind == "window-menu" and e["target"] == self.id:
                # (On what was found: Open and Open its directory. Anywhere else in the window: Help alone.)
                menu_on = e["index"]
                wimp.show_menu("Find", ["Open", "Open its directory", "Help"] if menu_on >= 0 else ["Help"])
            elif kind == "menu-choice":
                if e["index"] == (2 if menu_on >= 0 else 0):
                    self.help()
                else:
                    self.open(menu_on, directory=e["index"] == 1)
            elif kind == "item-drop" and e["target"] == self.id:
                self.dropped(e["text"].split("\n"))
            self.tick()


if __name__ == "__main__":
    args = sys.argv[1:]
    Find(args[0] if args else os.environ.get("HOME") or "/home", args[1] if len(args) > 1 else "").main()
