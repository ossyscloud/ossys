#!/bin/python
r"""!X2Go: sessions on X2Go servers, on the desktop. It runs /bin/x2go, which runs ssh and nxproxy.

X2Go sits on the icon bar while it runs. A click on its icon opens Connections: the saved
connections (name, user@host, session type) with New..., Edit..., Delete, Connect and
Sessions.... A connection says where (host, user, ssh port, an optional key file) and what (a
desktop: XFCE, MATE, LXDE, KDE; or one program, an xterm or a command of your own, whose windows
come one by one), and the screen size, keyboard layout and link speed.

Connect first lists the user's sessions on the server (x2go -l) in a terminal window of its own,
titled "X2Go: <name>": ssh asks its questions there (the server's key the first time, a password if
there is no key). x2go shares that ssh connection with every later one (OpenSSH's ControlMaster),
so they are asked once. With no sessions a new one starts at once; with any, a chooser lists them
(suspended or running), one row each, with Resume, Suspend and Terminate for the row chosen, and New, at its right.
Sessions... shows the same chooser.

A session is in one window (x2go -w: a rooted X server of its own, which x2go starts): a desktop, or
the windows of an xterm or a command, all inside it. Its terminal window closes itself once the
session is up, and stays, with the error, if x2go fails. Closing the session's window suspends the
session on the server and ends what ran here for it; when X2Go then has no other window open, it
quits. Quit suspends every session first.
"""

import os
import re
import shlex
import sys
import tempfile
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import x2golib as x  # noqa: E402
import ossys  # noqa: E402
from ossys import net, templates, toolbox, wimp  # noqa: E402

esc = x.esc
HELP = os.path.join(APP, "Help.html")
# Its objects (the Toolbox): the icon, the menus and Info, in its Res file, which includes
# the connection form designed in !WinEd (its Templates file).
RES = os.path.join(APP, "Res")
TEMPLATES = os.path.join(APP, "Templates")
HOME = os.path.expanduser("~")
# Links in a document are whole numbers made whole against this: what comes back is "/x2goapp/12", and 12 is a place in a table.
BASE = "/x2goapp/doc"
CLAIM = "x2go-app"
_procs = _files = None


def procs():
    global _procs
    if _procs is None:
        _procs = ossys.lookup("ossys:kernel/process@0.4")
    return _procs


def root():
    global _files
    if _files is None:
        _files = ossys.lookup("ossys:fs/fileswitch@0.3").root()
    return _files


def relay():
    try:
        return net.status()["transport"] == "relay"
    except (OSError, ossys.Error):
        return False


# ---- Windows ----

class Window:
    """Something on the desktop this app owns, which events are sent to."""

    def __init__(self, app, window):
        self.app, self.window, self.id = app, window, window.id()
        app.windows[self.id] = self

    def button(self, name): pass
    def link(self, text): pass
    def menu(self, text): pass

    def closed(self):
        """The window has gone (or is to go): let go of what hangs on it."""
        self.app.windows.pop(self.id, None)

    def close(self):
        self.closed()
        self.window.close()


class Dialog(Window):
    """A form made from a template: `handler(name, values, dialog)` is called when a button is pressed; it closes unless that returns True."""

    def __init__(self, app, template, handler):
        self.template = template
        super().__init__(app, template.window)
        self.handler = handler

    def close(self):
        self.closed()
        self.app.tb.close(self.template)

    def button(self, name):
        if not self.handler(name, dict(self.window.get_values()), self):
            self.close()


class Document(Window):
    """A document window whose links are a table of actions (never text from a server)."""

    def __init__(self, app, title):
        super().__init__(app, wimp.create_document(title))
        self.window.set_style("sans-serif", 14, False)
        self.links = {}

    def href(self, label, action, menu=None):
        """HTML for a link that runs `action`; `label` must already be escaped."""
        n = len(self.links) + 1
        self.links[n] = (action, menu)
        return f'<a href="{n}">{label}</a>'

    def entry(self, text):
        head, _, n = text.rpartition("/")
        return self.links.get(int(n)) if head == "/x2goapp" and n.isdigit() else None

    def link(self, text):
        found = self.entry(text)
        if found:
            found[0]()

    def menu(self, text):
        found = self.entry(text)
        if found and found[1]:
            found[1]()
        else:
            self.popup()

    def popup(self): pass


class Run:
    """/bin/x2go running on a terminal window of its own: what it says is shown there, and ssh asks its questions
    there (the window is its controlling terminal). `done(ok)` is called when it ends; the window closes itself if
    it ended cleanly, and stays, saying so, if not. With `output` (a file's path), what x2go prints goes there."""

    def __init__(self, app, title, argv, done, output=None):
        self.app, self.done, self.child, self.pid, self.shown = app, done, None, 0, True
        self.window = wimp.create_terminal(title, 90, 24)
        self.id = self.window.id()
        app.runs[self.id] = self
        self.window.set_help("X2Go's connection: what x2go and ssh say, and where ssh asks for a password or about the server's key.")
        self.tty = self.window.terminal()
        self.say("$ " + " ".join(shlex.quote(a) for a in argv))
        try:
            out = root().open_at(output.lstrip("/"), ["write", "create", "truncate"], 0o600) if output else self.window.terminal()
            stdio = [self.window.terminal(), out, self.window.terminal()]
            env = list(os.environ.items()) + ([] if "DISPLAY" in os.environ else [("DISPLAY", ":0")])
            self.child = procs().start(argv[0], argv, env, HOME, stdio, [], ["new_session"])
            self.pid = self.child.pid()
            # Its process group has the window's keyboard: Ctrl-C there reaches x2go.
            state = self.tty.get_terminal()
            state["foreground"] = self.pid
            self.tty.set_terminal(state)
        except (OSError, ossys.Error, ossys.CallError) as e:
            self.say(f"X2Go: could not start {argv[0]} ({getattr(e, 'code', e)}).")
            self.pid = 0

    def say(self, line):
        if self.shown:
            try:
                self.tty.write((x.show(line) + "\r\n").encode("utf-8"))
            except (ossys.Error, ossys.CallError):
                pass

    def check(self):
        """True once x2go has ended (and this run has been dealt with)."""
        if self.pid:
            try:
                ended = procs().wait_for(self.pid, ["nohang", "exited"])
            except ossys.Error:
                ended = {"pid": self.pid, "state": "killed", "code": -1, "signal": 0}
            if not ended["pid"]:
                return False
            ok = ended["state"] == "exited" and ended["code"] == 0
            if ok:
                self.close_window()
            elif ended["state"] == "exited":
                self.say(f"\r\nX2Go: x2go ended with status {ended['code']}: what went wrong is said above. Close this window when you have read it.")
            else:
                self.say(f"\r\nX2Go: x2go was ended by signal {ended['signal']}.")
        else:
            ok = False
        self.app.runs.pop(self.id, None)
        self.done(ok)
        return True

    def closed(self):
        """The user closed the window: the desktop hangs up on x2go (a session it holds is suspended)."""
        if self.shown:
            self.shown = False
            self.tty.close()

    def close_window(self):
        if self.shown:
            self.shown = False
            self.tty.close()
            self.window.close()


class Session(Run):
    """x2go -w: a session in a window of its own. Its terminal window is closed once x2go says it is connected (the
    session's window is then up), its keyboard given to no one first, so that the hang-up reaches x2go alone, which
    ignores it from then on. When x2go ends, the session's window has gone."""

    def __init__(self, app, c, argv):
        self.c, self.sid, self.up, self.told = c, None, False, False
        self.out = tempfile.mktemp(prefix="x2go-session-", dir="/tmp")
        super().__init__(app, f"X2Go: {x.show(c['name'])}", argv, self.ended, self.out)

    def check(self):
        if self.pid and not self.told:
            try:
                with open(self.out, "rb") as f:
                    said = f.read(1 << 16)
                sid, key = x.connected(said), x.full_screen(said)
            except OSError:
                sid = key = None
            if sid and not self.up:
                self.up, self.sid = True, sid
                self.release()
            if key:
                # (x2go brings a session out of X2Go's full-screen mode itself: this is for when it could not.)
                self.told = True
                self.app.say(
                    "This session is in X2Go's full-screen mode, in which it does not follow its window, and X2Go "
                    f"could not bring it out. Click in its window and type {x.show(key.replace('+', ' + '))} to leave that mode.",
                    f"X2Go: {x.show(self.c['name'])}")
        return super().check()

    def release(self):
        try:
            state = self.tty.get_terminal()
            state["foreground"] = 0
            self.tty.set_terminal(state)
        except (ossys.Error, ossys.CallError):
            pass
        self.close_window()

    def ended(self, ok):
        try:
            os.unlink(self.out)
        except OSError:
            pass
        # (Its window may be closed before x2go has said it is connected; its terminal window, if x2go failed, stays.)
        self.app.session_ended()

    def suspend(self):
        """As closing its window does: x2go suspends the session and ends what ran here for it."""
        if self.pid and self.child is not None:
            try:
                self.child.kill(15)
            except (ossys.Error, ossys.CallError):
                pass


class Connections(Document):
    """The main window: the saved connections."""

    def __init__(self, app):
        super().__init__(app, "X2Go connections")
        self.window.set_help("X2Go's connections. Click one to choose it; the menu button on one has what can be done with it.")
        self.sel = None

    def render(self):
        self.links = {}
        conns = self.app.conns
        if self.sel not in [c["name"] for c in conns]:
            self.sel = conns[0]["name"] if conns else None
        parts = ["<h2>Connections</h2>"]
        if not conns:
            parts.append("<p>There are no connections yet. <b>New...</b> makes one.</p>")
        else:
            rows = []
            for c in conns:
                name = esc(c["name"])
                label = f"<strong>{name}</strong>" if c["name"] == self.sel else name
                kind = esc(c["type"] if c["type"] != x.CUSTOM else f"Command: {c['command']}")
                rows.append(f"<tr><td>{self.href(label, lambda c=c: self.select(c), lambda c=c: self.row_menu(c))}</td>"
                            f"<td>{esc(x.target(c))}{esc(':' + str(c['port'])) if c['port'] != 22 else ''}</td><td>{kind}</td>"
                            f"<td>{self.href('[connect]', lambda c=c: self.app.connect(c))} "
                            f"{self.href('[sessions]', lambda c=c: self.app.sessions(c))}</td></tr>")
            parts.append("<table><tr><th>Name</th><th>Server</th><th>Session</th><th></th></tr>" + "".join(rows) + "</table>")
        parts.append(f"<p><small>Connections are kept in <code>{esc(x.STORE)}</code>. /home is emptied when this page reloads "
                     "(until cloud storage comes), so they last for this session only.</small></p>")
        self.window.set_document("".join(parts), BASE, "")
        none = "" if self.sel else "disabled"
        wimp.set_toolbar(self.window, [{"kind": "button", "name": "new", "label": "New..."},
                                       {"kind": "button", "name": "edit", "label": "Edit...", "value": none},
                                       {"kind": "button", "name": "delete", "label": "Delete", "value": none},
                                       {"kind": "button", "name": "connect", "label": "Connect", "value": none},
                                       {"kind": "button", "name": "sessions", "label": "Sessions...", "value": none}])
        self.window.set_status(self.app.note or (f"Chosen: {x.show(self.sel)}." if self.sel else "No connection chosen."))

    def chosen(self):
        return next((c for c in self.app.conns if c["name"] == self.sel), None)

    def select(self, c):
        self.sel = c["name"]
        self.render()

    def button(self, name):
        c = self.chosen()
        if name == "new":
            self.app.form()
        elif c and name == "edit":
            self.app.form(c)
        elif c and name == "delete":
            self.app.delete(c)
        elif c and name == "connect":
            self.app.connect(c)
        elif c and name == "sessions":
            self.app.sessions(c)

    def row_menu(self, c):
        self.sel = c["name"]
        self.render()
        self.app.tb.entry("row-menu", "connection", text=f"Connection '{x.show(c['name'])[:30]}'")
        self.app.popup("row-menu", self, c)

    def popup(self):
        self.app.popup("connections-menu", self)

    def closed(self):
        super().closed()
        self.app.main = None


class Chooser(Window):
    """A connection's sessions on its server (x2go -l): what Connect shows when there are any, and what Sessions... shows.
    The template "sessions": one list, a row a session (a radio of one group, over its columns: what it runs, display,
    state, when started), and the buttons at its right. Resume, Suspend and Terminate act on the row chosen and are greyed
    until there is one (Suspend unless it is running); New and Cancel always work. With one session it starts chosen.
    Arrows move the choice (the radios' own keys), Return resumes (Resume is the default button while it works), Escape
    cancels. What the server said is shown as plain text (labels), never as HTML."""

    ROW, TOP, LIST = 28, 56, 468   # a row's height, where the first is, the list's width

    def __init__(self, app, c, sessions=None):
        self.c, self.list, self.busy, self.sel = c, [], False, None
        self.note = ""
        if sessions is not None:
            self.take(sessions)
        made = templates.TemplateWindow("sessions", self.body(), title=self.title())
        super().__init__(app, made.window)
        if sessions is None:
            self.refresh()

    def title(self):
        return f"X2Go sessions: {x.show(self.c['name'])}"

    def take(self, sessions, odd=0):
        """A new list from the server: the session chosen stays chosen if it is still there; one alone is chosen."""
        self.list = list(sessions)
        ids = [s["id"] for s in self.list]
        if self.sel not in ids:
            self.sel = ids[0] if len(ids) == 1 else None
        self.note = self.count() + (f" ({odd} line{'s' if odd != 1 else ''} of the list could not be read.)" if odd else "")

    def count(self):
        n = len(self.list)
        if not n:
            return "There are no sessions on the server for this user. New starts one."
        return f"{n} session{'s' if n != 1 else ''}. Choose one, then Resume, Suspend or Terminate it; or New."

    def chosen(self):
        return next((s for s in self.list if s["id"] == self.sel), None)

    def states(self):
        """The buttons' values as things stand: "disabled" greys one; Resume, when it works, is the default (Return)."""
        s = None if self.busy else self.chosen()
        return {"resume": "default" if s else "disabled", "suspend": "" if s and s["state"] == "R" else "disabled",
                "terminate": "" if s else "disabled", "new": "disabled" if self.busy else "", "cancel": ""}

    def body(self):
        body = templates.load(TEMPLATES).body("sessions")
        states = self.states()
        rows = []
        for i, s in enumerate(self.list):
            what, display, state, started = (x.show(v) for v in x.columns(s))
            y = self.TOP + i * self.ROW
            # The columns first, then the row's radio over all of them, so that a click anywhere on the row chooses it.
            rows += [{"type": "label", "name": f"display{i}", "text": display, "x": 178, "y": y + 2, "width": 60, "height": 20},
                     {"type": "label", "name": f"state{i}", "text": state, "x": 242, "y": y + 2, "width": 86, "height": 20},
                     {"type": "label", "name": f"started{i}", "text": started, "x": 332, "y": y + 2, "width": 136, "height": 20},
                     {"type": "radio", "name": f"row{i}", "group": "rows", "text": what if len(what) <= 22 else what[:21] + "\u2026",
                      "value": "on" if s["id"] == self.sel else "off", "x": 0, "y": y, "width": self.LIST, "height": 24,
                      "help": x.show(f"Session {s['id']}. Click to choose it; Return resumes it.")}]
        below = self.TOP + len(self.list) * self.ROW + 4
        gadgets = []
        for g in body["gadgets"]:
            g = dict(g)
            if g["name"] == "head":
                g["text"] = f"Sessions of {x.show(x.target(self.c))}"
            elif g["name"] == "note":
                g["text"], g["y"] = self.note, below
                # (With no sessions, no columns to head.)
            elif g["name"].startswith("col-") and not self.list:
                continue
            elif g["name"] in states:
                g["value"] = states[g["name"]]
            gadgets.append(g)
        height = max(body["height"], below + 26)
        return dict(body, height=height, gadgets=gadgets + rows)

    def render(self):
        placed, form = templates.controls(self.body())
        self.window.set_form(placed, form)

    def buttons(self):
        """Only the buttons made again, as they now are: the list, and the keyboard's place in it, are left alone."""
        placed, _ = templates.controls(self.body())
        names = set(self.states())
        self.window.update_controls([p["control"] for p in placed if p["control"]["name"] in names])

    def changed(self, name, value):
        m = re.fullmatch(r"row(\d+)", name)
        if not m or value != "on" or int(m.group(1)) >= len(self.list):
            return
        self.sel = self.list[int(m.group(1))]["id"]
        self.buttons()

    def button(self, name):
        if name == "cancel":
            return self.close()
        if self.busy:
            return
        if name == "new":
            self.close()
            return self.app.start_session(self.c)
        s = self.chosen()
        if s is None or self.states().get(name) == "disabled":
            return
        if name == "resume":
            self.close()
            self.app.start_session(self.c, s["id"])
        elif name == "suspend":
            self.act(s, "suspend", f"Suspending {x.describe(s)}...", "suspended")
        elif name == "terminate":
            self.app.confirm("Terminate the session?", "Terminate this session? Programs running in it are ended.", "Terminate",
                             lambda: self.act(s, "terminate", f"Terminating {x.describe(s)}...", "terminated"))

    def refresh(self):
        if self.busy or not self.app.ready(self.c, "list"):
            return
        self.busy, self.note = True, "Listing the sessions..."
        self.render()

        def done(ok, sessions, odd):
            self.busy = False
            if ok:
                self.take(sessions, odd)
            else:
                self.note = f"The sessions could not be listed: the window X2Go: {x.show(self.c['name'])} says why."
            if self.id in self.app.windows:
                self.render()
        self.app.list_sessions(self.c, done)

    def act(self, s, action, doing, did):
        """Suspends or terminates a session on the server (x2go -s, -t), then lists again."""
        if self.busy or self.id not in self.app.windows or not self.app.ready(self.c, action):
            return
        self.busy, self.note = True, x.show(doing)
        self.render()

        def done(ok):
            self.busy = False
            if self.id not in self.app.windows:
                return
            if ok:
                self.refresh()
            else:
                self.note = f"The session could not be {did}: the window X2Go: {x.show(self.c['name'])} says why."
                self.render()
        argv = (x.suspend_argv if action == "suspend" else x.terminate_argv)(self.c, s["id"])
        self.app.run(f"X2Go: {x.show(self.c['name'])}", argv, done)


# ---- The application ----

class X2Go:
    def __init__(self):
        self.windows, self.runs, self.boxes, self.main, self.note, self.quitting = {}, {}, {}, None, "", False
        self.menu_for = (None, None)   # the window a menu shown was for, and the row it was over
        # Its objects: the icon (on the right, with the running tasks) is made as the file is loaded.
        self.tb = toolbox.load(RES)
        # (Started again while running: the new one hands over to this one, which shows its window.)
        self.claim = wimp.claim_files([CLAIM])
        self.conns, dropped = x.load()
        if dropped:
            self.note = f"{dropped} saved connection{'s' if dropped != 1 else ''} could not be read and {'were' if dropped != 1 else 'was'} left out."

    # -- Small dialogues --

    def say(self, message, title=None):
        if title is None:
            return self.tb.say(message)
        box = wimp.create_box(title, message, None, ["OK"])
        self.boxes[box.id()] = None

    def confirm(self, title, message, button, done):
        box = wimp.create_box(title, message, None, ["Cancel", button])
        self.boxes[box.id()] = lambda index, text: done() if index == 1 else None

    def popup(self, menu, win, row=None):
        """Shows one of the Res file's menus, for a window (and the row of its table it was over)."""
        self.menu_for = (win, row)
        self.tb.show_menu(menu, win.window.id())

    def help(self):
        win = Document(self, "X2Go help")
        with open(HELP, encoding="utf-8") as f:
            win.window.set_document(f.read(), BASE, "")

    def show_main(self):
        if self.main is None:
            self.main = Connections(self)
        self.main.render()

    def store(self):
        try:
            x.save(self.conns)
        except OSError as e:
            self.say(f"Could not save the connections in {x.show(x.STORE)}: {e.strerror or e}.")

    # -- Connections --

    def form(self, c=None):
        was = c or dict(x.DEFAULTS)

        def done(button, values, dialog):
            if button != "save":
                return False
            others = [o["name"] for o in self.conns if o is not c]
            new, wrong = x.check(values, others)
            if wrong:
                self.say("\n".join(wrong))
                return True
            if c is None:
                self.conns.append(new)
            else:
                self.conns[self.conns.index(c)] = new
            self.store()
            self.show_main()
            self.main.select(new)
            return False
        values = {k: was[k] for k in ("name", "host", "user", "port", "type", "command", "layout", "link", "key")}
        values["size"] = x.size_label(was["size"])
        values["dense"] = x.DENSE_LABELS[x.DENSE.index(was.get("dense", "sharp"))]
        sizes = [x.size_label(s) for s in x.SIZES] + ([] if was["size"] in x.SIZES else [was["size"]])
        form = self.tb.create("connection", title="Edit connection" if c else "New connection", values=values,
                                     options={"type": x.TYPE_LABELS, "size": sizes, "link": list(x.LINKS),
                                              "dense": x.DENSE_LABELS})
        Dialog(self, form, done)

    def delete(self, c):
        def go():
            if c in self.conns:
                self.conns.remove(c)
                self.store()
            if self.main:
                self.main.render()
        self.confirm("Delete the connection?", f"Delete the connection {x.show(c['name'])}? Its sessions on the server are not touched.", "Delete", go)

    # -- Running x2go --

    def ready(self, c, action):
        """True if everything `action` needs is there; if not, says what is missing, plainly, in a box."""
        wrong = x.missing(c, action, relay()) + (x.missing_server() if action in ("connect", "resume") else [])
        if wrong:
            self.say("\n\n".join(wrong), f"X2Go cannot reach {x.show(c['name'])}")
        return not wrong

    def desktop(self):
        try:
            return int(wimp.theme("desktop-width")), int(wimp.theme("desktop-height"))
        except ValueError:
            return 1280, 720

    def run(self, title, argv, done, output=None):
        r = Run(self, title, argv, done, output)
        if not r.pid:
            r.check()
        return r

    def list_sessions(self, c, done):
        """Lists the connection's sessions (x2go -l) in its terminal window, where ssh asks what it must; then
        done(ok, sessions, lines left out)."""
        out = tempfile.mktemp(prefix="x2go-list-", dir="/tmp")

        def listed(ok):
            try:
                with open(out, "rb") as f:
                    text = f.read(1 << 20)
                os.unlink(out)
            except OSError:
                text = b""
            sessions, odd = x.parse_list(text) if ok else ([], 0)
            done(ok, sessions, odd)
        r = self.run(f"X2Go: {x.show(c['name'])}", x.list_argv(c), listed, out)
        if r.pid and not c["key"]:
            r.say("X2Go: ssh asks for the password here (or uses your keys in ~/.ssh, ssh-agent and ~/.ssh/config).")

    def connect(self, c):
        """Lists the connection's sessions first: with none, a new one starts; with any, the chooser shows them."""
        if not self.ready(c, "connect"):
            return

        def listed(ok, sessions, odd):
            if ok and sessions:
                self.chooser(c, sessions)
            elif ok:
                self.start_session(c)
        self.list_sessions(c, listed)

    def start_session(self, c, sid=None):
        """A new session of the connection's (or with `sid`, that one resumed) in a window of its own."""
        if not self.ready(c, "resume" if sid else "connect"):
            return
        argv = x.resume_argv(c, sid, self.desktop()) if sid else x.connect_argv(c, self.desktop())
        r = Session(self, c, x.in_window(c, argv, x.density(wimp.get_option("display.density", "1"), os.environ.get("XOSSYS_DENSITY"))))
        if not r.pid:
            r.check()

    def chooser(self, c, sessions=None):
        """The connection's chooser: the one open, brought to the front and given these sessions (or listed again), or a new one."""
        for w in self.windows.values():
            if isinstance(w, Chooser) and w.c["name"] == c["name"]:
                w.c = c
                try:
                    getattr(w.window, "raise")()
                except (AttributeError, ossys.Error, ossys.CallError):
                    pass
                if sessions is None:
                    return w.refresh()
                w.take(sessions)
                return w.render()
        Chooser(self, c, sessions)

    def sessions(self, c):
        self.chooser(c)

    def live(self):
        return [r for r in self.runs.values() if isinstance(r, Session) and r.pid]

    def session_ended(self):
        """A session's window has gone: X2Go quits if nothing else of it is open."""
        if self.quitting or self.live() or self.windows or self.boxes or any(r.shown for r in self.runs.values()):
            return
        raise SystemExit(0)

    # -- Events --

    def quit(self):
        """Suspends every session (as closing its window does), waits for that, then ends."""
        self.quitting = True
        sessions = self.live()
        for r in sessions:
            r.suspend()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and any(r.id in self.runs for r in sessions):
            for r in list(self.runs.values()):
                r.check()
            time.sleep(0.2)
        self.leave()

    def leave(self):
        for r in list(self.runs.values()):
            r.close_window()
        raise SystemExit(0)

    def named(self, e):
        """An event the Res file names: a menu's choice, the icon, or a button of the connection form."""
        win, row = self.menu_for
        if e.name == "connections":
            self.show_main()
        elif e.name == "new":
            self.form()
        elif e.name == "help":
            self.help()
        elif e.name == "quit":
            self.quit()
        elif e.name in ("connect", "sessions", "edit", "delete") and row:
            {"connect": self.connect, "sessions": self.sessions, "edit": self.form, "delete": self.delete}[e.name](row)
        elif e.object == "connection":
            dialog = self.windows.get(e.window.id) if e.window is not None else None
            if dialog and e.name.endswith(".clicked"):
                dialog.button(e.component)
            elif dialog and e.name.endswith(".closed"):
                dialog.closed()

    def handle(self, event):
        e = self.tb.event(event)
        if e is None:
            return
        if e.name:
            return self.named(e)
        kind, target = event["kind"], event["target"]
        win = self.windows.get(target)
        if kind == "file-offered":
            self.show_main()
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "window-menu" and win:
            win.menu(event["text"])
        elif kind == "form-button" and win:
            win.button(event["text"])
        elif kind == "form-changed" and isinstance(win, Chooser):
            win.changed(event["text"], dict(win.window.get_values()).get(event["text"], ""))
        elif kind == "box-choice" and target in self.boxes:
            answer = self.boxes.pop(target)
            if answer:
                answer(event["index"], event["text"])
        elif kind == "window-closed":
            if win:
                win.closed()
            if target in self.runs:
                self.runs[target].closed()
            self.boxes.pop(target, None)
        elif kind == "quit-request":
            wimp.answer_quit(True)

    def main_loop(self):
        while True:
            event = wimp.poll(400 if self.runs else -1)
            if event["kind"] != "none":
                self.handle(event)
            for r in list(self.runs.values()):
                r.check()


def main():
    # If X2Go is already running, it shows its window and this one has nothing to do.
    if wimp.offer_file("/", CLAIM):
        return
    app = X2Go()
    app.show_main()
    app.main_loop()


if __name__ == "__main__":
    main()
