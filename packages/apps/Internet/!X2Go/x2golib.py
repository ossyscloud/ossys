"""x2golib: what !X2Go needs that is not the desktop (so that it can be tested alone).

A connection is a dict: name, host, user, port, type (a label of SESSION_TYPES), command (for
"Custom command"), size ("fit" or "<width>x<height>"), layout, link and key (a key file, or "").
`check` makes one from what was typed, or says what is wrong; `load` and `save` keep them in
~/.x2go/connections.json. The `*_argv` functions give /bin/x2go's argument lists: they are run
as lists, never through a shell; `in_window` makes a start or resume one in a window of its own
(-w: a rooted X server x2go starts for it, which the session follows; -D n on a
dense screen, `density`, so that the server draws n of its pixels to each of the desktop's and the session is told
96 n dots to the inch). What comes from a server (session lists) is untrusted text: `parse_list` takes only rows of
the expected shape, `describe` says what a row is in plain words (shown as plain text), and `esc`
is the only way any of it, or any name the user typed, goes into HTML.
"""

import html
import json
import os
import re
import shutil

X2GO = "/bin/x2go"
SSH = "/bin/ssh"
NXPROXY = "/usr/bin/nxproxy"
XSERVER = "/usr/bin/Xossys"
STORE = os.path.join(os.path.expanduser("~"), ".x2go", "connections.json")

# The kinds of session the form offers, in its order: (label, how, what x2go is given, what the server runs).
# A "desktop" is a whole desktop: x2go -d <name>, and the server's x2goruncommand starts the program its
# distribution has for that name (the last column: what it is on most servers). A "command" is one program.
# Either way the session is in one window (x2go -w): a command's windows are inside it, with no window manager.
SESSION_TYPES = (
    ("Terminal (xterm)", "command", "xterm", "xterm"),
    ("XFCE", "desktop", "XFCE", "startxfce4"),
    ("MATE", "desktop", "MATE", "mate-session"),
    ("LXDE", "desktop", "LXDE", "startlxde"),
    ("KDE", "desktop", "KDE", "startplasma-x11 (startkde on older servers)"),
    ("Custom command", "command", "", ""),
)
CUSTOM = "Custom command"
TYPE_LABELS = [t[0] for t in SESSION_TYPES]
# The session's screen as it starts (it follows its window after): "fit" is the desktop's own size (less a
# window's frame), worked out when connecting.
SIZES = ("fit", "800x600", "1024x768", "1280x720", "1280x800", "1366x768", "1600x900", "1920x1080")
FIT_LABEL = "Fit the desktop"
LINKS = ("modem", "isdn", "adsl", "wan", "lan")
# On a dense screen: "sharp" is the session at the screen's own pixels (its desktop told the resolution, to size its
# text by); "enlarged" is the session at the desktop's pixels, enlarged by the screen, for a server whose desktop
# keeps its text small.
DENSE = ("sharp", "enlarged")
DENSE_LABELS = ["Sharp", "Enlarged"]
DEFAULTS = {"name": "", "host": "", "user": "", "port": 22, "type": TYPE_LABELS[0], "command": "", "size": "fit",
            "layout": "us", "link": "adsl", "key": "", "dense": "sharp"}
STATES = {"R": "Running", "S": "Suspended"}
# A session's name says its type and command: user-<display>-<time>_st<type><command>_dp<depth>.
_KIND = re.compile(r"_st([A-Z])(.*)_dp\d+$")

_HOST = re.compile(r"[A-Za-z0-9][A-Za-z0-9.:-]{0,252}")
_USER = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,63}")
_LAYOUT = re.compile(r"[A-Za-z0-9_(),+-]{1,32}")
_GEOMETRY = re.compile(r"(\d{3,4})x(\d{3,4})")
_SESSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._@+:-]{0,199}")
_CREATED = re.compile(r"[0-9][0-9T:.-]{0,31}")
_CONTROL = re.compile("[\x00-\x1f\x7f]")
_UNSAFE = re.compile("[\x00-\x08\x0b-\x1f\x7f‪-‮⁦-⁩]")


# ---- Text made safe to show ----

def show(s):
    """Text from anywhere as plain text to display: no control characters, none that reorder text."""
    if isinstance(s, bytes):
        s = s.decode("utf-8", "replace")
    return _UNSAFE.sub("�", str(s))


def esc(s):
    """Text as HTML. The only way a server's text, or a name typed by the user, goes into a page."""
    return html.escape(show(s), quote=True)


# ---- Connections ----

def type_of(label):
    """The session type with this label: (label, how, what, server command)."""
    return next((t for t in SESSION_TYPES if t[0] == label), SESSION_TYPES[0])


def size_label(size):
    return FIT_LABEL if size == "fit" else size


def size_value(label):
    return "fit" if label == FIT_LABEL else label


def check(fields, others=()):
    """A connection made from what was typed (a dict of strings or values), and a list of what is wrong with it
    (sentences; empty if nothing). `others` are the names already taken."""
    c = dict(DEFAULTS)
    c.update({k: fields[k] for k in DEFAULTS if k in fields and fields[k] is not None})
    wrong = []
    for k in ("name", "host", "user", "command", "layout", "key"):
        c[k] = str(c[k]).strip()
    if not c["name"] or len(c["name"]) > 64 or _CONTROL.search(c["name"]):
        wrong.append("Give the connection a name (up to 64 characters).")
    elif c["name"] in others:
        wrong.append(f"There is already a connection called {show(c['name'])}.")
    if not _HOST.fullmatch(c["host"]):
        wrong.append("Give the server's host name or address (letters, digits, dots, hyphens; not starting with a hyphen).")
    if not _USER.fullmatch(c["user"]):
        wrong.append("Give the user name on the server (letters, digits, dot, underscore, hyphen; not starting with a hyphen).")
    try:
        c["port"] = int(str(c["port"]).strip())
    except ValueError:
        c["port"] = 0
    if not 1 <= c["port"] <= 65535:
        wrong.append("The ssh port is a number from 1 to 65535 (22 usually).")
    if c["type"] not in TYPE_LABELS:
        wrong.append("Choose a session type.")
    if c["type"] == CUSTOM:
        if not c["command"] or len(c["command"]) > 200 or _CONTROL.search(c["command"]):
            wrong.append("A custom session needs the command to run on the server (one line, up to 200 characters).")
    else:
        c["command"] = ""
    c["size"] = size_value(str(c["size"]).strip())
    if c["size"] != "fit":
        m = _GEOMETRY.fullmatch(c["size"])
        if not m or not (320 <= int(m.group(1)) <= 7680 and 200 <= int(m.group(2)) <= 4320):
            wrong.append("The desktop size is 'Fit the desktop' or a width and height such as 1024x768.")
    if not _LAYOUT.fullmatch(c["layout"]):
        wrong.append("The keyboard layout is a short name such as us, gb or de.")
    if c["dense"] in DENSE_LABELS:
        c["dense"] = DENSE[DENSE_LABELS.index(c["dense"])]
    if c["dense"] not in DENSE:
        wrong.append("On a dense screen, the session is Sharp or Enlarged.")
    if c["link"] not in LINKS:
        wrong.append(f"The link speed is one of {', '.join(LINKS)}.")
    if c["key"] and (not c["key"].startswith("/") or len(c["key"]) > 1024 or _CONTROL.search(c["key"])):
        wrong.append("The ssh key file is a whole path, such as /home/.ssh/id_ed25519, or nothing.")
    return c, wrong


def load(path=STORE):
    """The saved connections (those that are whole and right; others are left out), and how many were left out."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return [], 0
    except (OSError, ValueError):
        return [], 1
    items = data.get("connections") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return [], 1
    out, dropped = [], 0
    for item in items:
        if not isinstance(item, dict) or not all(isinstance(item.get(k, ""), (str, int)) for k in DEFAULTS):
            dropped += 1
            continue
        c, wrong = check(item, [x["name"] for x in out])
        if wrong:
            dropped += 1
        else:
            out.append(c)
    return out, dropped


def save(connections, path=STORE):
    """Writes the connections (readable by the user alone), replacing the file whole."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    temporary = path + ".new"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with open(fd, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "connections": [{k: c[k] for k in DEFAULTS} for c in connections]}, f, indent=1)
        f.write("\n")
    os.replace(temporary, path)


# ---- x2go's argument lists ----

def target(c):
    return f"{c['user']}@{c['host']}"


def _ssh(c):
    return (["-p", str(c["port"])] if c["port"] != 22 else []) + (["-i", c["key"]] if c["key"] else [])


def geometry(c, desktop=(1280, 720)):
    """The session's screen size for x2go -g: the connection's, or for "fit" the desktop's less a window's frame."""
    if c["size"] != "fit":
        return c["size"]
    w, h = desktop
    return f"{max(640, (w - 8) // 2 * 2)}x{max(480, (h - 40) // 2 * 2)}"


def _session_opts(c, desktop):
    return ["-g", geometry(c, desktop), "-k", c["layout"], "-L", c["link"]]


def density(screen, forced=None):
    """X's pixels to each of the desktop's, as the X server chooses them: XOSSYS_DENSITY's (`forced`) if set, else
    the screen's density (the option display.density, "1.5") rounded to the nearest whole number; 1 to 4."""
    try:
        n = int(forced) if forced else int(float(screen or "1") + 0.5)
    except ValueError:
        n = 1
    return max(1, min(4, n))


def in_window(c, argv, n=1):
    """A start or resume (connect_argv, resume_argv) as a session in one window of its own: x2go -w (-F, which says the
    same, for an older x2go), the session's screen following the window's size from the size it starts at,
    and a session x2go finds in X2Go's full-screen mode brought out of it; -N the connection's name, for the
    window's title; at a density `n` above 1, unless the connection is to be enlarged, -D n (the session's size
    stays in the desktop's pixels)."""
    return argv[:1] + ["-w", "-F"] + (["-D", str(n)] if n > 1 and c.get("dense") != "enlarged" else []) + \
        (["-N", c["name"]] if c["name"] else []) + argv[1:]


def connect_argv(c, desktop=(1280, 720)):
    """x2go's arguments to start a new session of the connection's type."""
    _, how, what, _ = type_of(c["type"])
    argv = [X2GO, *_session_opts(c, desktop), *_ssh(c)]
    if how == "desktop":
        return argv + ["-d", what, target(c)]
    return argv + [target(c), what or c["command"]]


def valid_session(sid):
    return bool(_SESSION.fullmatch(sid or ""))


def _session(sid):
    if not valid_session(sid):
        raise ValueError(f"not a session name: {show(sid)}")
    return sid


def resume_argv(c, sid, desktop=(1280, 720)):
    return [X2GO, *_session_opts(c, desktop), *_ssh(c), "-r", _session(sid), target(c)]


def suspend_argv(c, sid):
    return [X2GO, *_ssh(c), "-s", _session(sid), target(c)]


def terminate_argv(c, sid):
    return [X2GO, *_ssh(c), "-t", _session(sid), target(c)]


def list_argv(c):
    return [X2GO, *_ssh(c), "-l", target(c)]


# ---- What x2go -l prints ----

def parse_list(text):
    """The sessions in `x2go -l`'s table (SESSION DISPLAY STATE CREATED PORT), as dicts with id, display,
    state ("R" or "S"), created and port; and how many lines were not of that shape (left out)."""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    sessions, odd = [], 0
    for line in text.splitlines():
        words = line.split()
        if not words or words == ["no", "sessions"] or words == ["SESSION", "DISPLAY", "STATE", "CREATED", "PORT"]:
            continue
        if (len(words) == 5 and valid_session(words[0]) and words[1].isdigit() and len(words[1]) <= 6 and words[2] in STATES
                and _CREATED.fullmatch(words[3]) and words[4].isdigit() and len(words[4]) <= 5):
            sessions.append(dict(zip(("id", "display", "state", "created", "port"), words)))
        else:
            odd += 1
    return sessions, odd


def columns(s):
    """A row of the list as the chooser's columns, in plain words: what the session runs, its display, its state
    ("Suspended" or "Running") and when it was started."""
    m = _KIND.search(s["id"])
    kind, what = (m.group(1), m.group(2)) if m else ("", "")
    if kind == "S":
        what = "Shadow session"
    elif what and kind == "D" and what in [t[2] for t in SESSION_TYPES if t[1] == "desktop"]:
        what = f"{what} desktop"
    return what or "Session", s["display"], STATES[s["state"]], s["created"].replace("T", " ")[:16]


def describe(s):
    """A row of the list in plain words: what the session runs and where, and when it was started."""
    what, display, _, created = columns(s)
    return f"{what} on display {display}, started {created}"


def connected(text):
    """The session x2go -w said it is connected to ("connected <session>" on its output), or None."""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    for line in text.splitlines():
        words = line.split()
        if len(words) == 2 and words[0] == "connected" and valid_session(words[1]):
            return words[1]
    return None


def full_screen(text):
    """The keystroke x2go -w said to type, when it could not bring a session out of X2Go's full-screen mode itself
    ("full-screen <session> <keystroke>" on its output; the keystroke as the server's agent names it, Ctrl+Shift+Alt+f
    unless the server changed it), or None. Only a keystroke of the expected shape is taken."""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    for line in text.splitlines():
        words = line.split()
        if len(words) == 3 and words[0] == "full-screen" and valid_session(words[1]) and re.fullmatch(r"[A-Za-z0-9]{1,8}(\+[A-Za-z0-9_]{1,12}){0,6}", words[2]):
            return words[2]
    return None


# ---- What a connection needs before it can be tried ----

def missing(c, action, relay, exists=os.path.exists, which=shutil.which, environ=None):
    """Plain sentences saying what is needed and not there for `action` ("connect", "resume", "list", "suspend",
    "terminate"); empty if nothing is. `relay` is whether the ossys-netd helper carries the network. X2GO_SSH and
    X2GO_NXPROXY (stand-ins x2go is told to use) are looked for in their place."""
    environ = os.environ if environ is None else environ
    out = []
    if not exists(X2GO):
        out.append(f"The x2go program ({X2GO}) is not in this system.")
    ssh = environ.get("X2GO_SSH", "")
    if ssh:
        if not which(ssh):
            out.append(f"The ssh program X2GO_SSH names ({show(ssh)}) was not found.")
    else:
        if not exists(SSH):
            out.append(f"ssh ({SSH}) is not in this system.")
        if not relay:
            out.append("X2Go reaches the server over ssh, which needs the ossys-netd helper running on your computer: "
                       "start it, and see Configure > Network (netstatus says what the network uses now).")
    if action in ("connect", "resume"):
        proxy = environ.get("X2GO_NXPROXY", "")
        if proxy and not which(proxy):
            out.append(f"The nxproxy X2GO_NXPROXY names ({show(proxy)}) was not found.")
        elif not proxy and not exists(NXPROXY):
            out.append(f"nxproxy ({NXPROXY}), which shows the session's windows here, is not in this system.")

    if c.get("key") and not exists(c["key"]):
        out.append(f"The ssh key file {show(c['key'])} does not exist. /home is emptied when this page reloads, so a key "
                   "kept there has to be made or copied again each session; or leave the key out and give the password.")
    return out


def missing_server(exists=os.path.exists, which=shutil.which, environ=None):
    """What a session in a window of its own needs besides `missing`'s: the X server x2go -w starts (X2GO_XSERVER,
    a stand-in, looked for in its place)."""
    environ = os.environ if environ is None else environ
    server = environ.get("X2GO_XSERVER", "")
    if server and not which(server):
        return [f"The X server X2GO_XSERVER names ({show(server)}) was not found."]
    if not server and not exists(XSERVER):
        return [f"The X server ({XSERVER}), which holds the session's window, is not in this system."]
    return []
