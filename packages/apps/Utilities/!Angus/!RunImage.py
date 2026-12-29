#!/bin/python
"""!Angus: OSSys's assistant. This first version holds a conversation with a language model and does nothing else: it has
no way to see or change anything, and the model is told so (ADR 0170).

One window: the conversation, with a field along the top to write in (Return or Send; Stop while an answer comes), New, and
Conversations, a second window with those kept: a click on a title opens it to go on with, and each can be renamed or
deleted, or all of them deleted.

The model is chosen in Configure (Angus), which alone can set the key. This program asks through the Net module, which adds
the key and chooses the address: it cannot read the key. Or it is the model inside OSSys, which is held in memory while
the window is open and let go when it closes or after ten minutes without a question.

An answer is read by a thread, which wakes this one by offering it a pseudo-file ("angus:wake"), as !Chat does. What a model
writes goes into the document only through anguslib.esc and anguslib.render, and a link's target is a number into a table
kept here, never text of the model's; no picture is fetched.
"""

import os
import queue
import subprocess
import sys
import threading
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import anguslib as a  # noqa: E402
import ossys  # noqa: E402
from ossys import localmodel, toolbox, wimp  # noqa: E402

esc = a.esc
BASE = "/angus/doc"
CLAIM, WAKE = "angus-app", "angus:wake"
HELP = "/apps/Docs/Angus.html"
SECTION = "/apps/!Configure/Sections/Angus.json"
IDLE = 600          # seconds after which the model inside OSSys is let go
SHOW_EVERY = 0.25   # seconds between two showings of an answer as it comes
ENDS = {"length": "The answer stopped here, at the most it may have. Ask Angus to go on.",
        "refused": "The model declined to answer this.", "stopped": "Stopped."}
_started = []


def start(argv):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    _started[:] = [p for p in _started if p.poll() is None]
    _started.append(subprocess.Popen(argv, cwd="/home", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))


class Work(threading.Thread):
    """A question being answered: the thread that asks, and what has come. `over`: the window has done with it."""

    def __init__(self, app, talk, model, fetch):
        super().__init__(daemon=True)
        self.app, self.talk, self.model, self.fetch = app, talk, model, fetch
        self.text, self.halt, self.over, self.note = "", threading.Event(), False, ""

    def tell(self, note=None):
        if note is not None:
            self.note = note
        self.app.wake()

    def say(self, words):
        self.text += words
        self.tell("")

    def run(self):
        try:
            if self.fetch:
                try:
                    localmodel.download(lambda n: self.tell(f"Downloading the model: {n}% of 1.02 GB"), self.halt.is_set)
                except OSError as e:
                    raise a.Stopped if self.halt.is_set() else a.Failure(f"The model could not be downloaded: {e.strerror or e}. What came was deleted.") from None
            local = isinstance(self.model, a.Inside)
            self.tell("Reading the model into memory..." if local and self.model.process is None else "Thinking...")
            result = a.converse(self.model, self.talk.messages, self.say, self.halt)
        except a.Stopped:
            result = {"text": "", "end": "stopped", "left_out": 0, "used": 0, "why": None}
        except Exception as e:  # (a fault of ours is said, not lost with the thread)
            result = {"text": self.text, "end": "failed", "left_out": 0, "used": 0, "why": a.Failure(f"Something went wrong in Angus ({type(e).__name__}).")}
        self.app.done.put((self, result))
        self.tell()


class Window:
    """A document window whose links are numbers into a table of actions."""

    def __init__(self, app, title):
        self.app, self.window, self.links = app, wimp.create_document(title), {}
        self.id = self.window.id()
        self.window.set_style("sans-serif", 14, False)

    def href(self, label, action):
        """HTML for a link that does `action`; `label` must already be HTML."""
        n = len(self.links) + 1
        self.links[n] = action
        return f'<a href="{n}">{label}</a>'

    def link(self, text):
        head, _, n = text.rpartition("/")
        if head == "/angus" and n.isdigit() and int(n) in self.links:
            self.links[int(n)]()

    def close(self):
        try:
            self.window.close()
        except (ossys.Error, ossys.CallError):
            pass

    def front(self):
        try:
            getattr(self.window, "raise")()
        except (AttributeError, ossys.Error, ossys.CallError):
            pass


class Main(Window):
    def __init__(self, app):
        super().__init__(app, "Angus")
        self.window.set_help("Angus: write in the field along the top and press Return.")
        self.typed, self.answering, self.follow, self.at = "", None, True, 0

    def remember(self):
        self.typed = dict(self.window.get_values()).get("message", self.typed)
        return self.typed

    def toolbar(self):
        self.answering = self.app.work is not None
        wimp.set_toolbar(self.window, [
            {"kind": "field", "name": "message", "label": "", "value": self.typed, "options": ["focus"]},
            {"kind": "button", "name": "stop" if self.answering else "send", "label": "Stop" if self.answering else "Send"},
            {"kind": "button", "name": "new", "label": "New"},
            {"kind": "button", "name": "talks", "label": "Conversations"}])

    def web_link(self, url, label):
        return self.href(label, lambda: self.app.open_web(url))

    def render(self, at=None):
        app, talk = self.app, self.app.talk
        self.links = {}
        parts = []
        if not talk.messages:
            parts.append(self.welcome())
        for m in talk.messages:
            parts.append(self.said(m))
        work = app.work if app.work and app.work.talk is talk else None
        if work:
            parts.append(f"<p><b>Angus</b></p>{a.render(work.text, self.web_link)}")
        elif talk.messages and talk.messages[-1]["role"] == "user":
            again = self.href("Try again", app.ask)
            why = app.why.get(talk.name)
            setup = f" &nbsp; {self.href('Configure...', app.configure)}" if why and why.setup else ""
            parts.append(f"<p><i>{esc(why) if why else 'This was not answered.'}</i></p><p>{again}{setup}</p>")
        # (While an answer comes the end is kept in sight, until the user scrolls back up.)
        try:
            now = int(self.window.scroll_position())
        except (ossys.Error, ossys.CallError, TypeError, ValueError):
            now = 0
        if now < self.at - 40:
            self.follow = False
        self.at = now
        self.window.set_document("".join(parts) + '<p id="end"></p>', BASE, at or ("#end" if self.follow else str(now)))
        title = talk.title or "New conversation"
        self.window.set_title(f"{a.one_line(title)} - Angus")
        if self.answering != (app.work is not None):
            self.remember()
            self.toolbar()
        self.status()

    def welcome(self):
        app = self.app
        if app.settings["provider"] == "none":
            return ("<h2>Angus</h2><p>Angus is OSSys's assistant. It is <b>off</b> until you choose the model that answers: a company's, with a key of "
                    "your own; one on a computer of yours; or the small one that runs inside OSSys, which sends nothing anywhere.</p>"
                    f"<p>{self.href('Choose in Configure...', app.configure)} &nbsp; {self.href('Help', app.help)}</p>")
        return ("<h2>Angus</h2><p>Write in the field along the top and press Return.</p><p>This is a conversation and nothing more: Angus cannot see your "
                f"files, windows or settings, and cannot do anything on your computer. {app.where()} What it says may be wrong.</p><p>{self.href('Help', app.help)}</p>")

    def said(self, m):
        when = time.strftime("%d %b %Y, %H:%M", time.localtime(m["at"]))
        if m["role"] == "user":
            return f"{'' if m is self.app.talk.messages[0] else '<hr>'}<p><b>You</b> <small>{esc(when)}</small></p><p>{esc(m['text']).replace(chr(10), '<br>')}</p>"
        copy = self.href("Copy", lambda: wimp.set_clipboard(a.show(m["text"])))
        out = [f"<p><b>Angus</b> <small>{esc(a.one_line(m.get('model', ''), 80))} &nbsp; {copy}</small></p>", a.render(m["text"], self.web_link)]
        if m.get("left_out"):
            n = m["left_out"]
            out.append(f"<p><small><i>This conversation is long: the oldest {n} message{'s were' if n > 1 else ' was'} not sent with this question, so the model did not know of {'them' if n > 1 else 'it'}.</i></small></p>")
        if m.get("end") in ENDS:
            out.append(f"<p><small><i>{ENDS[m['end']]}</i></small></p>")
        return "".join(out)

    def status(self):
        app = self.app
        if app.work:
            note = app.work.note if app.work.talk is app.talk else f"Angus is answering in another conversation: {a.one_line(app.work.talk.title, 40)}"
        else:
            note = app.where()
            limit, provider = app.settings["daily_limit"], app.settings["provider"]
            if provider not in ("none", "inside"):
                note += f" Used today: {app.used.today():,}{f' of {limit:,}' if limit else ''} tokens."
        self.window.set_status(note)


class Talks(Window):
    """The conversations kept."""

    def __init__(self, app):
        super().__init__(app, "Conversations - Angus")

    def render(self):
        app = self.app
        self.links = {}
        rows = []
        for t in app.history.all():
            when = time.strftime("%d %b %Y, %H:%M", time.localtime(t.at))
            rows.append(f"<tr><td>{self.href(esc(a.one_line(t.title, 80)), lambda t=t: app.open(t.name))}</td><td><small>{esc(when)}</small></td>"
                        f"<td><small>{self.href('Rename', lambda t=t: app.rename(t))} &nbsp; {self.href('Delete', lambda t=t: app.delete(t))}</small></td></tr>")
        self.window.set_document(f"<table>{''.join(rows)}</table><p>{self.href('Delete all...', app.delete_all)}</p>" if rows else "<p>No conversations are kept.</p>", BASE, "")
        self.window.set_status(f"Kept in {a.HOME[len('/home/'):]} in your home folder")


class Angus:
    def __init__(self):
        self.tb = toolbox.load(os.path.join(APP, "Res"))
        self.claim = wimp.claim_files([CLAIM])
        self.asker = ossys.lookup("ossys:model/asker@0.1")
        self.history, self.used = a.History(), a.Used()
        self.main = self.talks = self.work = self.inside = None
        self.talk, self.why, self.boxes, self.done = self.history.new(), {}, {}, queue.SimpleQueue()
        self.woken, self.shown, self.last = False, 0, 0
        self.look()

    # -- The model --

    def look(self):
        """What Configure has set, now. (The key is not among it: only whether there is one.)"""
        self.settings = self.asker.status()
        if self.settings["provider"] != "inside" and self.work is None:
            self.let_go()

    def where(self):
        """Where the words go, in a sentence."""
        p = self.settings["provider"]
        if p == "none":
            return "Angus is off: no model is chosen."
        if p == "inside":
            return "The model runs inside OSSys: what you write goes nowhere."
        who = a.Provider(None, self.settings).who
        return f"What you write is sent to {who} ({self.settings['model'] or 'no model chosen'})."

    def let_go(self):
        if self.inside is not None:
            self.inside.close()
            self.inside = None

    def send(self, text):
        if self.work or not text.strip():
            return
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Configure", self.configure)
        if self.ready(lambda: self.send(text)):
            try:
                self.talk.add("user", text.strip())
            except OSError as e:
                return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
            self.main.typed = ""
            self.main.toolbar()
            self.ask(ready=True)

    def ready(self, go):
        """True if a question may be asked now; else the user is told, or asked, and `go` is done if they agree."""
        limit = self.settings["daily_limit"]
        if self.settings["provider"] == "inside":
            if os.path.exists(localmodel.PATH) or self.fetch:
                return True
            facts = "\n".join(f"{name}: {what}" for name, what in localmodel.FACTS)

            def yes():
                self.fetch = True
                go()
            self.box(f"The model inside OSSys is not here yet.\n\n{facts}\n\nDownload it now?", "Download", yes)
            return False
        if limit and self.used.today() >= limit:
            self.box(f"Today's limit of {limit:,} tokens is reached ({self.used.today():,} used), so nothing was sent. It starts again at midnight. "
                     "To go on today, raise the limit in Configure.", "Configure", self.configure)
            return False
        return True

    fetch = False

    def ask(self, ready=False):
        """Asks for an answer to the conversation's last message."""
        if self.work or not self.talk.messages or self.talk.messages[-1]["role"] != "user":
            return
        if not ready:
            self.look()
            if self.settings["provider"] == "none":
                return self.box("Angus is off: choose the model that answers in Configure.", "Configure", self.configure)
            if not self.ready(self.ask):
                return
        if self.settings["provider"] == "inside":
            self.inside = self.inside or a.Inside(localmodel.PATH, localmodel.threads())
            model = self.inside
        else:
            model = a.Provider(self.asker, self.settings)
        self.why.pop(self.talk.name, None)
        self.work, self.fetch, fetch = Work(self, self.talk, model, self.fetch), False, self.fetch
        self.work.fetch = fetch and not os.path.exists(localmodel.PATH)
        self.work.note = "Asking..."
        self.work.start()
        self.main.follow = True
        self.main.render("#end")

    def stop(self):
        work = self.work
        if work and not work.halt.is_set():
            work.halt.set()
            work.model.halt()
            work.note = "Stopping..."
            # (A provider that has not begun to answer cannot be hurried: its thread is left to end by itself.)
            if isinstance(work.model, a.Provider):
                self.finish(work, {"text": work.text, "end": "stopped", "left_out": 0, "used": 0, "why": None})
            elif self.main:
                self.main.status()

    def finish(self, work, result):
        """An answer's end: kept, counted, shown."""
        if result["used"]:
            self.used.add(result["used"])
        if work.over:
            return self.main and self.main.status()
        work.over, self.work, self.last = True, None, time.monotonic()
        if result["end"] == "failed":
            self.why[work.talk.name] = result["why"]
        if result["text"].strip() or result["end"] == "refused":
            more = {k: v for k, v in (("left_out", result["left_out"]), ("end", result["end"] if result["end"] in ENDS else "")) if v}
            try:
                work.talk.add("assistant", result["text"], model=a.one_line(self.settings["model"] or work.model.who, 80), **more)
            except OSError as e:
                self.box(f"The answer could not be kept: {e.strerror or e}.")
        if result["end"] == "failed" and result["text"].strip():
            self.box(str(result["why"]))
        if self.main:
            self.main.render()
        else:
            self.let_go()
        if self.talks:
            self.talks.render()

    def wake(self):
        """Called by a Work's thread: this one looks at what has come."""
        if not self.woken:
            self.woken = True
            try:
                wimp.offer_file(WAKE, CLAIM)
            except (ossys.Error, ossys.CallError):
                self.woken = False

    def drain(self):
        while not self.done.empty():
            self.finish(*self.done.get())
        if self.work and self.main:
            if self.work.note:
                self.main.status()
            elif time.monotonic() - self.shown >= SHOW_EVERY:
                self.main.render()
                self.shown = time.monotonic()
        if self.inside and not self.work and time.monotonic() - self.last > IDLE:
            self.let_go()

    # -- Conversations --

    def new(self):
        self.show()
        self.main.remember()
        self.talk = self.history.new()
        self.main.follow = True
        self.main.render("#end")

    def open(self, name):
        try:
            # (One being answered is the very object the answer is added to.)
            self.talk = self.work.talk if self.work and self.work.talk.name == name else self.history.open(name)
        except (OSError, ValueError):
            return self.box("That conversation is no longer there.")
        self.show()
        self.main.follow = True
        self.main.render("#end")

    def same(self, talk):
        """The object in use for a conversation of the list."""
        return next((t for t in (self.talk, self.work and self.work.talk) if t and t.name == talk.name), talk)

    def rename(self, talk):
        def done(text):
            self.same(talk).rename(text)
            self.refresh()
        self.box("The conversation's name:", "Rename", done, talk.title)

    def delete(self, talk):
        self.box(f"Delete the conversation '{a.one_line(talk.title)}'? It cannot be brought back.", "Delete", lambda: self.forget([talk]))

    def delete_all(self):
        self.box("Delete every conversation? They cannot be brought back.", "Delete all", lambda: self.forget(self.history.all()))

    def forget(self, talks):
        for t in talks:
            if self.work and self.work.talk.name == t.name:
                work = self.work
                work.over, self.work = True, None
                work.halt.set()
                work.model.halt()
                if work.model is self.inside:
                    self.let_go()
            try:
                self.history.delete(t.name)
            except OSError as e:
                self.box(f"'{a.one_line(t.title)}' could not be deleted: {e.strerror or e}.")
            if self.talk.name == t.name:
                self.talk = self.history.new()
        self.refresh()

    def refresh(self):
        for w in (self.main, self.talks):
            if w:
                w.render()

    # -- Windows --

    def show(self):
        if self.main is None:
            self.look()
            self.main = Main(self)
            self.main.toolbar()
            self.main.render("#end")
        else:
            self.main.front()

    def show_talks(self):
        if self.talks is None:
            self.talks = Talks(self)
        else:
            self.talks.front()
        self.talks.render()

    def box(self, message, button=None, done=None, field=None):
        w = wimp.create_box("Message from Angus", a.show(message), field, ["Cancel", button] if button else ["OK"])
        self.boxes[w.id()] = (done, field is not None)

    def configure(self):
        try:
            if not wimp.offer_file(SECTION, "configure"):
                start(["/bin/python", "/apps/!Configure/!RunImage.py", SECTION])
        except OSError as e:
            self.box(f"Configure could not be started: {e.strerror or e}.")

    def help(self):
        try:
            start(["/bin/browse", HELP])
        except OSError as e:
            self.box(f"The help page could not be opened: {e.strerror or e}.")

    def open_web(self, url):
        try:
            wimp.open_url(url)
        except (ossys.Error, ossys.CallError):
            self.box(f"Could not open {url}")

    def leave(self):
        # (What has come of an answer is kept.)
        if self.work:
            self.stop()
        if self.work:
            self.finish(self.work, {"text": self.work.text, "end": "stopped", "left_out": 0, "used": 0, "why": None})
        self.let_go()
        raise SystemExit(0)

    # -- Events --

    def button(self, name):
        if name in ("message", "send"):
            text = self.main.remember()
            if self.work:
                self.main.status()
            else:
                self.send(text)
        else:
            {"stop": self.stop, "new": self.new, "talks": self.show_talks}.get(name, lambda: None)()

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        e = self.tb.event(event)
        if e is None:
            return
        if e.name:
            do = {"main": self.show, "new": self.new, "talks": self.show_talks, "configure": self.configure, "help": self.help, "quit": self.leave}.get(e.name)
            return do and do()
        win = next((w for w in (self.main, self.talks) if w and w.id == target), None)
        if kind == "file-offered":
            if event["text"] == WAKE:
                self.woken = False
            else:
                self.show()
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "form-button" and win is self.main and win:
            self.button(event["text"])
        elif kind == "window-menu" and win:
            self.tb.show_menu("icon-menu", win.id)
        elif kind == "window-focus" and win and win is self.main and not self.work:
            # (Configure may have been used meanwhile.)
            had = self.settings
            self.look()
            if had != self.settings:
                win.render()
        elif kind == "close-request" and win:
            win.close()
            self.closed(win)
        elif kind == "window-closed" and win:
            self.closed(win)
        elif kind == "box-choice" and target in self.boxes:
            done, field = self.boxes.pop(target)
            if done and event["index"] == 1:
                done(event["text"]) if field else done()

    def closed(self, win):
        if win is self.talks:
            self.talks = None
        elif win is self.main:
            self.main = None
            self.stop()
            if not self.work:
                self.let_go()

    def loop(self):
        while True:
            wait = -1
            if self.work and not self.work.note:
                wait = int(SHOW_EVERY * 1000)
            elif self.inside and not self.work:
                wait = max(1000, int((self.last + IDLE - time.monotonic()) * 1000) + 100)
            event = wimp.poll(wait)
            if event["kind"] != "none":
                self.handle(event)
            self.drain()


def main():
    # If Angus is already running, it shows its window and this one has nothing to do.
    if wimp.offer_file("/", CLAIM):
        return
    app = Angus()
    app.show()
    app.loop()


if __name__ == "__main__":
    main()
