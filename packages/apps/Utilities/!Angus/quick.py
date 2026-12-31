"""What the Ask bar can do itself, with no model (ADR 0187): `rows` makes, from what the user has typed, the things it could be: an application, a file or
folder by its name, a setting, a page of help, a window, a sum. By fixed forms and names, not by understanding: a sentence matches nothing here.

A row is the user's own act: it says all that it will do, and is done when they choose it, with no question. So it does no more than a double-click in
a viewer would, and less: a file is opened by the program for its type and never run for what it is, and nothing of an application's in /home is listed.
"""

import decimal
import html
import json
import os
import re
import time

import actions as x     # (nothing of it is used before both are there)
import anguslib as a
import changes

ROWS_MOST = 8
FILES_MOST, FILES_SECONDS, DEEP = 20_000, 3, 8      # what is looked at for files' names: names alone, and never kept
SECTIONS, DOCS = "/apps/!Configure/Sections", "/apps/Docs"
OPEN, FIND = r"(?:open|start|run|launch|show|show me)", r"(?:find|search|search for|look for)"
NAMED = {"text size": "zoom", "tabs": "window_tabs", "sound": "volume", "background": "backdrop", "wallpaper": "backdrop"}      # other names for changes.SETTINGS


class Row:
    """`does`: what choosing it does, in words, the first of them the act; `more`: beside it, smaller; `do`: does it. `kind` is for the tests."""

    def __init__(self, kind, does, more, do):
        self.kind, self.does, self.more, self.do = kind, does, more, do


def shown(name, most=80):
    """A name from outside as it may be shown: on one line, what cannot be seen in it as codes."""
    return a.one_line("".join(c if c.isprintable() else f"[{ord(c):04X}]" for c in name), most)


# ---- Sums ----

def total(text):
    """What a sum comes to, in words, or None if it is not one. Read here a character at a time: nothing of it is ever run."""
    left = re.sub(r"(?<=\d),(?=\d{3}(?!\d))", "", text.strip().rstrip("=").strip()).replace("×", "*").replace("÷", "/").replace("−", "-").replace("**", "^")
    if len(left) > 100 or not re.fullmatch(r"[\d.+\-*/^() %]+", left) or not re.search(r"[\d)%]\s*[+\-*/^]\s*[-+(.\d]|\d\s*%", left):
        return None
    parts = re.findall(r"\d+(?:\.\d*)?|\.\d+|[-+*/^()%]", left)
    if "".join(parts) != left.replace(" ", "") or re.search(r"[\d.]\s+[\d.]", left):
        return None
    at = 0

    def take(*which):
        nonlocal at
        if at < len(parts) and parts[at] in which:
            at += 1
            return parts[at - 1]
        return None

    def one():
        nonlocal at
        if sign := take("-", "+"):
            n = one()
            return -n if sign == "-" else n
        if take("("):
            n = added()
            if not take(")"):
                raise ValueError
        elif at < len(parts) and parts[at][0] in ".0123456789":
            n, at = decimal.Decimal(parts[at]), at + 1
        else:
            raise ValueError
        while take("%"):
            n /= 100
        if take("^"):
            power = one()
            if abs(power) > 1000:
                raise ValueError
            n **= power
        return n

    def times():
        n = one()
        while sign := take("*", "/"):
            n = n * one() if sign == "*" else n / one()
        return n

    def added():
        n = times()
        while sign := take("+", "-"):
            n = n + times() if sign == "+" else n - times()
        return n
    try:
        with decimal.localcontext(prec=30):
            n = added()
            if at != len(parts) or not n.is_finite():
                return None
        with decimal.localcontext(prec=15):
            n = (+n).normalize()
        return f"{n:f}" if n == 0 or -12 < n.adjusted() < 21 else str(n)
    except (ValueError, ArithmeticError, RecursionError):
        return None


# ---- What there is ----

class Known:
    """What the rows are made from, each read when first wanted and forgotten with the bar. (`files` is read by a thread, `look`; until then there are none.)"""

    def __init__(self, desk, applications):
        self.desk, self.files, self.read = desk, None, {"applications": applications}

    def get(self, what):
        if what not in self.read or callable(self.read[what]):
            try:
                self.read[what] = (self.read.get(what) or getattr(self, what))()
            except (OSError, ValueError):
                self.read[what] = []
        return self.read[what]

    def sections(self):
        """Configure's sections and what is set in each: [(the section's title, its file, [its labels])]"""
        found = []
        for name in sorted(os.listdir(SECTIONS)):
            if name.endswith(".json"):
                with open(f"{SECTIONS}/{name}", encoding="utf-8") as f:
                    it = json.load(f)
                found.append((it.get("title") or name[:-5], f"{SECTIONS}/{name}", [c[2] for c in it.get("controls") or () if c[1] and c[2]]))
        return found

    def pages(self):
        """The pages of help and their headings: [(the words, the page's title, its address)]"""
        found = []
        for name in sorted(os.listdir(DOCS)):
            if not name.endswith(".html"):
                continue
            with open(f"{DOCS}/{name}", encoding="utf-8") as f:
                text = f.read()
            words = lambda s: html.unescape(re.sub(r"<[^>]*>", "", s)).strip()
            title = words((re.search(r"<title>(.*?)</title>", text, re.S) or ["", name[:-5]])[1])
            found.append((title, "", f"{DOCS}/{name}"))
            found += [(words(h), title, f"{DOCS}/{name}#{i}") for i, h in re.findall(r'<h[23] id="([\w-]+)">(.*?)</h[23]>', text, re.S)]
        return found

    def windows(self):
        return self.desk.windows()

    def look(self, stopped, home="/home"):
        """The names of the files and folders of the home folder, the nearest first: [(path, whether it is a folder)]. Nothing of a file is read. Names that
        begin with a dot, applications, and what is mounted within are passed over."""
        found, now, until, others = [], [home], time.monotonic() + FILES_SECONDS, set(x.mounts()) - {home}
        for _ in range(DEEP):
            after = []
            for d in now:
                try:
                    with os.scandir(d) as entries:
                        for e in entries:
                            if e.name[0] in ".!" or e.path in others:
                                continue
                            folder = e.is_dir(follow_symlinks=False)
                            found.append((e.path, folder))
                            if folder and e.name != "node_modules":
                                after.append(e.path)
                except OSError:
                    continue
                if stopped() or len(found) >= FILES_MOST or time.monotonic() > until:
                    return found[:FILES_MOST]
            now = after
        return found


def like(words, name):
    """How well a name answers to what was typed: 0 the same, 1 it begins so, 2 a word of it does, 3 it is in it; None: not at all."""
    words, name = words.casefold(), name.casefold()
    if words == name:
        return 0
    if len(words) < 2:
        return None
    if name.startswith(words):
        return 1
    if re.search(r"(?:^|[\W_])" + re.escape(words), name):
        return 2
    return 3 if len(words) > 2 and words in name else None


def best(words, things, name, most):
    """The `most` of `things` whose name answers best, in their order where that is the same."""
    found = [(n, i, t) for i, t in enumerate(things) if (n := like(words, name(t))) is not None]
    return [t for _, _, t in sorted(found, key=lambda f: f[:2])[:most]]


# ---- Rows ----

def rows(text, known, app):
    """What the user may mean, the likeliest first; [] for a question. `app`: configure(section), browse(address), find(words), copy(text), changed(label, old, new)."""
    text = " ".join(text.split())
    if not text or len(text) > 200:
        return []
    out = []
    if (n := total(text)) is not None:
        out.append(Row("sum", f"{shown(text.rstrip('= '))} = {n}", "Return copies it", lambda: app.copy(n)))
    if m := re.fullmatch(rf"{FIND} (.+)", text, re.I):
        out.append(Row("find", f"Find “{shown(m[1])}” in your files", "opens Find", lambda words=m[1]: app.find(words)))
    if m := re.fullmatch(r"(?:help|help on|help with|help about)(?: (.+))?", text, re.I):
        for words, title, address in best(m[1], known.get("pages"), lambda p: p[0], 4) if m[1] else [("OSSys help pages", "", f"{DOCS}/Index.html")]:
            out.append(Row("help", f"Help: {shown(words)}", title, lambda address=address: app.browse(address)))
    if m := re.fullmatch(r"(?:go to|switch to) (.+)", text, re.I):
        for w in best(m[1], known.get("windows"), lambda w: w["title"], 4):
            out.append(Row("window", f"Go to the window “{shown(w['title'])}”", shown(w["task"], 40), lambda w=w: known.desk.arrange("bring_to_front", w["id"])))
    if out:
        return out[:ROWS_MOST]
    out += setting(text, known, app)
    asked = re.fullmatch(rf"{OPEN} (.+)", text, re.I)
    words = asked[1] if asked else text
    out += [Row("path", *r) for r in [named(words, known)] if r]
    apps = known.get("applications") or {}
    for name in best(words, sorted(apps), str, 4):
        out.append(Row("application", f"Open {name}", "application", lambda name=name: started(known.desk, apps[name])))
    if not asked:
        for title, file, labels in known.get("sections"):
            if like(words, title) in (0, 1):
                out.append(Row("configure", f"Configure: {title}", "", lambda file=file: app.configure(file)))
            for label in best(words, labels, str, 2) if len(words) > 2 else ():
                out.append(Row("configure", f"Configure: {shown(label)}", f"in {title}", lambda file=file: app.configure(file)))
    out = [*out[:ROWS_MOST - 3], *files(words, known, ROWS_MOST - len(out[:ROWS_MOST - 3]))]
    if not out and len(words.split()) < 3 and not text.endswith("?"):
        # (A word or two that name nothing here are more likely a name than a question: they are not to be sent anywhere by a quick Return.)
        out = [Row("find", f"Find “{shown(words)}” in your files", "opens Find", lambda: app.find(words))]
    return out


def started(desk, app):
    if not x.genuine(app):
        raise x.Refused("It is not the system's own copy of that application.")
    desk.start(app)


def files(words, known, most):
    """Those by name in the home folder, once it has been looked through."""
    return [Row("file", f"{'Show the folder' if folder else 'Open'} {shown(os.path.basename(path))}", f"in {shown(os.path.dirname(path))}", lambda path=path, folder=folder: opened(known.desk, path, folder))
            for path, folder in best(words, known.files or (), lambda f: os.path.basename(f[0]), most)]


def named(words, known):
    """A path that was typed: what is there."""
    if not words.startswith(("/", "~/")) and words != "~":
        return {"home": ("Show your home folder", "", lambda: known.desk.show("/home"))}.get(words.casefold())
    path = os.path.normpath("/home" + words[1:] if words[0] == "~" else words)
    if os.path.isdir(path):
        return f"Show the folder {shown(path, 200)}", "", lambda: opened(known.desk, path, True)
    return (f"Open {shown(path, 200)}", "", lambda: opened(known.desk, path, False)) if os.path.isfile(path) else None


def opened(desk, path, folder):
    """A folder in a viewer; a file in the program for its type (text in Edit), or, where there is none, its folder. It is never run for what it is."""
    if folder:
        return desk.show(path)
    types, ext = desk.types(), os.path.splitext(path)[1][1:].lower()
    action = types.get("txt" if ext in ("log", "csv", "sh", "py", "js") else ext)
    if not action:
        with open(path, "rb") as f:
            action = types.get("txt") if x.is_text(f.read(4096)) else None
    if not action:
        return desk.show(os.path.dirname(path))
    desk.run([*action.split(" "), path])


def setting(text, known, app):
    """A change of one of changes.SETTINGS, said in full: "zoom 125", "theme frost", "mute"."""
    said, desk = re.sub(r"^(?:set|change|turn) ", "", text.casefold()), known.desk
    pick = None
    if m := re.fullmatch(r"(bigger|larger|smaller)(?: text)?|text (bigger|larger|smaller)", said):
        steps, now = changes.SETTINGS["zoom"][2](), desk.option("display.scale") or "100%"
        n = (steps.index(now) if now in steps else 0) + (-1 if "smaller" in said else 1)
        pick = ("zoom", steps[n]) if 0 <= n < len(steps) else None
    elif said in ("mute", "unmute"):
        pick = "mute", "on" if said == "mute" else "off"
    else:
        for name in sorted([*changes.SETTINGS, *NAMED], key=len, reverse=True):
            if m := re.fullmatch(rf"{re.escape(name).replace('_', ' ')}(?: to)? (.+)", said):
                name = NAMED.get(name, name)
                pick = next(((name, v) for v in changes.SETTINGS[name][2]() if v.casefold() in (m[1], m[1] + "%") or m[1].rstrip("%") == v.casefold()), None)
                break
    if not pick:
        return []
    try:
        label, was, will, old, new = changes.setting(desk, *pick)
    except x.Refused as e:       # (it is so already)
        return [Row("already", str(e).rstrip("."), "", lambda: None)]
    return [Row("setting", f"{label}: {was} to {will}", "it can be put back", lambda: app.changed(label, old, new))]
