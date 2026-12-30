#!/bin/python
"""!Angus: OSSys's assistant: a conversation with a language model (ADR 0170), which the user may show a file, and which may
look at the list of windows, arrange them, read files, open things and change files and settings, most of it only once the user
has said yes (ADR 0171: all of it, with its checks, is actions.py; what it changes, and Put back, changes.py; a longer request's plan, plan.py;
the record of it all, record.py). The model inside OSSys only talks.

One window: the conversation, with a field of several lines below it to write in (Return or Send; Stop while an answer comes), Show a
file (or drop one on the window, or write its path), New, and Conversations, a second window with those kept: a click on
a title opens it to go on with, and each can be renamed or deleted, or all of them deleted. Closing the window stops nothing:
the icon shows that Angus works, and its menu has Stop.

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

import actions  # noqa: E402
import anguslib as a  # noqa: E402
import changes  # noqa: E402
import plan  # noqa: E402
import record  # noqa: E402
import ossys  # noqa: E402
from ossys import localmodel, toolbox, wimp  # noqa: E402

esc = a.esc
BASE = "/angus/doc"
CLAIM, WAKE, TEST = "angus-app", "angus:wake", "angus:test"     # (TEST: Configure asks for the speed to be tested)
HELP = "/apps/Docs/Angus.html"
SECTION = "/apps/!Configure/Sections/Angus.json"
IDLE = 600          # seconds after which the model inside OSSys is let go
SHOW_EVERY = 0.25   # seconds between two showings of an answer as it comes
LONG = 15           # seconds after which an answer's end is told to a user who is in another window (or it had a plan)
TOLD_EVERY = 60     # seconds between two notices that a question waits, while OSSys is in view
ENDS = {"length": "The answer stopped here, at the most it may have. Ask Angus to go on.",
        "refused": "The model declined to answer this.", "stopped": "Stopped.",
        "actions": "Angus stopped here, as it was not to go on. Ask it to go on if there is more to do.",
        "refusals": "You said no twice, so Angus stopped here. Tell it what you want instead.",
        "budget": "Angus stopped here: today's limit of tokens is reached."}
_started = []


def start(argv):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    _started[:] = [p for p in _started if p.poll() is None]
    _started.append(subprocess.Popen(argv, cwd="/home", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))


class Work(threading.Thread):
    """A question being answered: the thread that asks, and what has come. `over`: the window has done with it."""

    def __init__(self, app, talk, model, fetch, budget=None):
        super().__init__(daemon=True)
        self.app, self.talk, self.model, self.fetch, self.budget = app, talk, model, fetch, budget
        self.text, self.halt, self.over, self.note, self.fresh, self.begun, self.asked = "", threading.Event(), False, "", False, time.monotonic(), 0
        self.actions = actions.Actions(app.desk, app.record, app.mine, app.choices, self.halt.is_set, model.who, kept=app.kept,
                                       session=app.session, private=actions.holds(talk.messages), seen={f["path"]: f["cut"] for m in talk.messages for f in m.get("files") or () if f["path"]},
                                       changed=self.moved, waiting=self.waits) if isinstance(model, a.Provider) else None

    def did(self):
        return list(self.actions.done) if self.actions else []

    def plan(self):
        return [dict(s) for s in self.actions.plan.steps] if self.actions else []

    def moved(self):
        """Something was done, or a step ticked: the window shows it."""
        self.fresh = True
        self.tell("")

    def waits(self):
        """The page is about to ask the user something. (No word of what it is about: a notice may show on a locked screen.)"""
        away = self.app.away()
        if away and (away == "hidden" or time.monotonic() - self.asked > TOLD_EVERY or not self.asked):
            self.asked = time.monotonic()
            self.app.notify("Angus waits for your answer", "OSSys asks whether it may do something.")

    def tell(self, note=None):
        if note is not None:
            self.note = note
        self.app.wake()

    def say(self, words):
        self.text += words
        self.fresh = True
        self.tell("")

    def run(self):
        try:
            if self.fetch:
                try:
                    localmodel.download(self.fetch, lambda n: self.tell(f"Downloading the model: {n}% of {self.fetch.gb}"), self.halt.is_set)
                except OSError as e:
                    raise a.Stopped if self.halt.is_set() else a.Failure(f"The model could not be downloaded: {e.strerror or e}. What came was deleted.") from None
            local = isinstance(self.model, a.Inside)
            if local:
                self.model.note, self.model.tell = "", self.tell
            self.tell("Thinking...")
            result = self.answer()
            if local and self.model.note:
                result["note"] = self.model.note
        except a.Stopped:
            result = {"text": "", "end": "stopped", "left_out": 0, "used": 0, "why": None}
        except Exception as e:  # (a fault of ours is said, not lost with the thread)
            result = {"text": self.text, "end": "failed", "left_out": 0, "used": 0, "why": a.Failure(f"Something went wrong in Angus ({type(e).__name__}).")}
        self.app.done.put((self, result))
        self.tell()

    def answer(self):
        return a.converse(self.model, self.talk.messages, self.say, self.halt, self.actions, self.budget)


class Test(Work):
    """The speed of the model inside OSSys, tested because the user asked. (Its conversation is an empty one, never kept.)"""

    def answer(self):
        try:
            tested = self.model.test(self.halt)
        except a.Failure as e:
            return {"end": "failed", "why": e}
        return {"end": "tested" if tested else "stopped", "tested": tested}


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


class Sent(Window):
    """Exactly what was sent, or what an action was asked and answered: a window to read, with nothing to press in it."""

    def __init__(self, app, title, parts):
        super().__init__(app, a.one_line(title, 80))
        self.window.set_document("".join(f"<p><b>{esc(head)}</b></p><pre>{esc(text)}</pre>" for head, text in parts), BASE, "")


class Main(Window):
    def __init__(self, app):
        super().__init__(app, "Angus")
        self.window.set_help("Angus: write in the field at the bottom and press Return.")
        self.answering, self.follow, self.at = None, True, 0

    def typed(self):
        return dict(self.window.get_values()).get("message", "")

    def bar(self, empty=False):
        """The field and the buttons. What is being written stays as it is, but once it was sent (`empty`)."""
        self.answering = self.app.work is not None
        wimp.set_bottom_bar(self.window, [
            {"kind": "field", "name": "message", "label": "Write to Angus", "value": "", "options": ["lines", "focus", *([] if empty else ["keep"])]},
            {"kind": "button", "name": "stop" if self.answering else "send", "label": "Stop" if self.answering else "Send"},
            {"kind": "button", "name": "show", "label": "Show a file..."},
            {"kind": "button", "name": "window", "label": "Show a window..."},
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
            parts.append(f"<p><b>Angus</b></p>{self.done(work.did(), steps=work.plan())}{a.render(work.text, self.web_link)}")
        elif talk.messages and talk.messages[-1]["role"] == "user":
            again = self.href("Try again", app.ask)
            why = app.why.get(talk.name)
            setup = f" &nbsp; {self.href('Configure...', app.configure)}" if why and why.setup else ""
            parts.append(f"<p><i>{esc(why) if why else 'This was not answered.'}</i></p><p>{again}{setup}</p>")
        for n, f in enumerate(app.showing):
            see = self.href("See it", lambda f=f: app.see("Goes with your next message", [(a.named(f), f["text"])]))
            out = self.href("Take it out", lambda n=n: app.take_out(n))
            parts.append(f"<p><small>Goes with your next message{esc(app.to_whom())}: {esc(actions.file_words(f))} &nbsp; {see} &nbsp; {out}</small></p>")
        if app.unread:
            parts.append(f"<p><small><b>{esc(app.unread)}</b></small></p>")
        parts.append(self.yeses())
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
            self.bar()
        self.status()

    def yeses(self):
        """What the user has said yes to until Angus quits, each to be taken back."""
        app, now = self.app, self.app.session.now()
        if not now:
            return ""
        rows = [f"<li><small>{esc(a.one_line(words, 300))}{'' if left is None else f' ({left} more)'} &nbsp; {self.href('Take back', lambda key=key: app.take_back(key))}</small></li>"
                for key, words, left in (now if app.all_yeses else now[-3:])]
        more = "" if len(rows) == len(now) else f"{self.href(f'{len(now) - len(rows)} more...', app.show_yeses)} &nbsp; "
        return f"<hr><p><small>By your yes, until Angus quits, it may:</small></p><ul>{''.join(rows)}</ul>{f"<p><small>{more}{self.href('Take back all', app.take_back)}</small></p>" if len(now) > 1 else ''}"

    def welcome(self):
        app = self.app
        if app.settings["provider"] == "none":
            return ("<h2>Angus</h2><p>Angus is OSSys's assistant. It is <b>off</b> until you choose the model that answers: a company's, with a key of "
                    "your own; one on a computer of yours; or the small one that runs inside OSSys, which sends nothing anywhere.</p>"
                    f"<p>{self.href('Choose in Configure...', app.configure)} &nbsp; {self.href('Help', app.help)}</p>")
        if app.settings["provider"] == "inside":
            may = "This model holds a conversation and nothing more: it sees a file only if you show it one, and cannot do anything on your computer."
        else:
            may = ("Angus can look at the list of your windows, arrange them, and open applications and documents, when you ask. For the rest OSSys asks you: "
                   "a yes to a folder, a website or an application counts until Angus quits, and what may change your files is asked about each time. You choose when it asks in Configure. It is given what is in a window only if you point at it. Each thing it does is a line here: press the line to see exactly what was sent.")
        return ("<h2>Angus</h2><p>Write in the field below and press Return; Shift and Return begin a new line. To show it a file, drop it on this window, press Show a file, or type its path. Show a window gives it the text of one you point at.</p>"
                f"<p>{may} {esc(app.where())} What it says may be wrong.</p><p>{self.href('Help', app.help)}</p>")

    def done(self, did, undo=None, steps=()):
        """What an answer did: a line for each action, below the step of its plan if it had one. `undo`: the Actions that arranged
        windows, while they can be put back."""
        put_back = f"<p><small>{self.href('Undo arrangement', lambda: self.app.undo(undo))}</small></p>" if undo and undo.before else ""
        if not steps:
            return self.lines(did) + put_back
        out = [self.lines([d for d in did if d.get("step") not in range(len(steps))]), f"<p><small>Plan: {esc(plan.count(steps))}</small></p>"]
        for i, s in enumerate(steps):
            words = f"{plan.MARKS[s['state']]} {i + 1}. {esc(s['text'])}"
            why = "" if not s["why"] else f" <small>({esc(s['why'])})</small>"
            out.append(f"<p>{f'<b>{words}</b>' if s['state'] == 'now' else words}{why}</p>{self.lines([d for d in did if d.get('step') == i])}")
        return "".join(out) + put_back

    def lines(self, did):
        out = []
        for d in did:
            to = f", sent to {d['to']}" if isinstance(d.get("to"), str) else ""
            see = [("The model asked for", d["asked"]), (f"It was told{to and ' (' + to[2:] + ')'}", d["sent"])]
            if isinstance(d.get("change"), str):
                see.append(("What went (-) and what came (+)", d["change"]))
            if isinstance(d.get("command"), str):
                see.insert(0, ("The command", d["command"]))
            if isinstance(d.get("files"), str):
                see.append(("Made (+), deleted (-) and changed (*)", d["files"]))
            # (Only what was read or found is said to be sent, on the line: "Opened letter.txt, sent to" would say that the file was.)
            out.append(f"<li><small>{self.href(esc(d['line'] + (to if d.get('sends') is True else '')), lambda see=see: self.app.see('What Angus did', see))}{self.back(d.get('kept'))}</small></li>")
        return f"<ul>{''.join(out)}</ul>" if out else ""

    def back(self, key):
        """Beside the line of a change: Put back, or that it was."""
        may = self.app.kept.may(key) if key else ""
        return f" &nbsp; {self.href('Put back', lambda: self.app.put_back(key))}" if may == "yes" else " &nbsp; (put back)" if may == "back" else ""

    def said(self, m):
        when = time.strftime("%d %b %Y, %H:%M", time.localtime(m["at"]))
        if m["role"] == "user":
            shown, to = [], self.app.talk.went_to(m)
            for f in m.get("files") or ():
                see = [("Sent, with your words", a.content(m))]
                line = f"Read {actions.file_words(f)}, " + (f"sent to {', '.join(to)}" if to else "not sent yet")
                shown.append(f"<li><small>{self.href(esc(line), lambda see=see: self.app.see('What was sent', see))}</small></li>")
            shown += [f"<li><small>{esc(n)}</small></li>" for n in m.get("notes") or () if isinstance(n, str)]
            return (f"{'' if m is self.app.talk.messages[0] else '<hr>'}<p><b>You</b> <small>{esc(when)}</small></p><p>{esc(m['text']).replace(chr(10), '<br>')}</p>"
                    + (f"<ul>{''.join(shown)}</ul>" if shown else ""))
        copy = self.href("Copy", lambda: wimp.set_clipboard(a.show(m["text"])))
        out = [f"<p><b>Angus</b> <small>{esc(a.one_line(m.get('model', ''), 80))} &nbsp; {copy}</small></p>",
               self.done(m.get("did") or (), self.app.undos.get(id(m)), m.get("plan") or ()), a.render(m["text"], self.web_link)]
        if m.get("left_out"):
            n = m["left_out"]
            out.append(f"<p><small><i>This conversation is long: the oldest {n} message{'s were' if n > 1 else ' was'} not sent with this question, so the model did not know of {'them' if n > 1 else 'it'}.</i></small></p>")
        if m.get("unable"):
            out.append("<p><small><i>This model could only talk: by the way Angus asks it, it does not take actions.</i></small></p>")
        if isinstance(m.get("note"), str):
            out.append(f"<p><small><i>{esc(m['note'])}</i></small></p>")
        if m.get("end") in ENDS:
            out.append(f"<p><small><i>{ENDS[m['end']]}</i></small></p>")
        return "".join(out)

    def status(self):
        app = self.app
        if app.work:
            note = app.work.note or self.working() if app.work.talk is app.talk or isinstance(app.work, Test) else f"Angus is answering in another conversation: {a.one_line(app.work.talk.title, 40)}"
        else:
            note = app.where()
            limit, provider = app.settings["daily_limit"], app.settings["provider"]
            if provider not in ("none", "inside"):
                note += f" Used today: {app.used.today():,}{f' of {limit:,}' if limit else ''} tokens."
        self.window.set_status(note)

    def working(self):
        steps = self.app.work.plan()
        now = next((i for i, s in enumerate(steps, 1) if s["state"] == "now"), None)
        return f"Step {now} of {len(steps)}: {steps[now - 1]['text']}" if now else ""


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


class Changes(Window):
    """What Angus changed in the last 30 days, the newest first, each with Put back: whether or not its conversation is kept."""

    def __init__(self, app):
        super().__init__(app, "Files and settings changed - Angus")

    def render(self):
        app, rows = self.app, []
        self.links = {}
        for key, what in reversed(list(app.kept.all().items())):
            did = f"Setting: {what['setting']}" if "setting" in what else f"By a command in {what.get('folder')}: {what['command']}" if "command" in what else f"{'Made' if what.get('made') else 'Changed'} {what.get('path')}"
            may = "Put back already" if app.kept.may(key) == "back" else self.href("Put back", lambda key=key: app.put_back(key))
            rows.append(f"<tr><td>{esc(a.one_line(actions.clean(did), 300))}</td><td><small>{esc(f'{key[:10]}, {key[11:13]}:{key[13:15]}')}</small></td><td><small>{may}</small></td></tr>")
        self.window.set_document(f"<table>{''.join(rows)}</table><p>{self.href('Delete what is kept...', app.delete_kept)}</p>" if rows else "<p>Angus has changed nothing that is still kept.</p>", BASE, "")
        self.window.set_status(f"Old contents are kept for {changes.KEEP_DAYS} days, and {changes.KEEP_MOST // 1_000_000} MB of them")


class Angus:
    def __init__(self):
        self.tb = toolbox.load(os.path.join(APP, "Res"))
        self.claim = wimp.claim_files([CLAIM])
        self.asker = ossys.lookup("ossys:model/asker@0.4")
        self.history, self.used = a.History(), a.Used()
        self.main = self.talks = self.work = self.inside = None
        self.talk, self.why, self.boxes, self.done = self.history.new(), {}, {}, queue.SimpleQueue()
        self.woken, self.shown, self.last = False, 0, 0
        self.desk, self.record = actions.Desk(), record.Record(self.asker)
        self.recorded, self.cleared, self.windows = None, False, queue.SimpleQueue()
        self.showing, self.choosing, self.sheets, self.undos, self.agreed = [], None, {}, {}, set()
        self.kept, self.session, self.changed = changes.Kept(), actions.Session(), None
        self.all_yeses, self.unread, self.busy = False, "", None
        self.kept.room(0)     # (those past their days go, though nothing is changed today)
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
            return "The model runs inside OSSys: what you write and show goes nowhere."
        who = a.Provider(None, self.settings).who
        return f"What you write and show is sent to {who} ({self.settings['model'] or 'no model chosen'})."

    def let_go(self):
        if self.inside is not None:
            self.inside.close()
            self.inside = None

    def to_whom(self):
        return "" if self.settings["provider"] in ("none", "inside") else f" to {a.Provider(None, self.settings).who}"

    # -- What the user shows --

    def room(self):
        most = actions.INSIDE_MOST if self.settings["provider"] == "inside" else actions.SHOWN_MOST
        return most - sum(f["chars"] for f in self.showing)

    def show_files(self, paths):
        """Files the user dropped or chose: read now, sent with the next message. (Never called for what a program or a model says.)"""
        self.look()
        self.unread, refused = "", []
        for path in paths:
            try:
                if len(self.showing) >= actions.FILES_MOST:
                    raise actions.Refused(f"At most {actions.FILES_MOST} files go with one message.")
                if all(f["path"] != path for f in self.showing):
                    self.showing.append(actions.show_file(path, self.room()))
            except actions.Refused as e:
                refused.append(f"{a.one_line(path, 200)}\n{e}")
        self.show()
        self.main.follow = True
        self.main.render("#end")
        if refused:
            self.box("Not read:\n\n" + "\n\n".join(refused[:6]))

    def show_window(self):
        """The user is to point at a window, in the page's own way: what they let be given goes with the next message, as a file does."""
        self.show()
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        most = min(self.room(), actions.POINTED_MOST)
        if len(self.showing) >= actions.FILES_MOST or most < 200:
            return self.box("There is no room left for it with this message.")
        to = self.giving()

        def ask():
            try:
                w = actions.point_page(to, most).answer()
                said = (to, w and actions.window_shown(w, self.choices().get("window-titles") is True), "")
            except actions.Refused as e:
                said = (to, None, str(e))
            except (ossys.Error, ossys.CallError, LookupError) as e:
                said = (to, None, f"You could not be asked for a window ({getattr(e, 'code', None) or type(e).__name__}).")
            self.windows.put(said)
            self.wake()
        threading.Thread(target=ask, daemon=True).start()

    def giving(self):
        """Who is given what the user shows, as the page says it."""
        return "the model inside OSSys, which sends it nowhere" if self.settings["provider"] == "inside" else a.Provider(None, self.settings).who

    def window_given(self, to, f, why):
        if f:
            self.showing.append({**f, "to": to})
            self.show()
            self.main.follow = True
            self.main.render("#end")
        elif why:
            self.box(why)

    def choose(self):
        """The system's file chooser. What is chosen comes as a file-chosen event."""
        if self.choosing is None:
            try:
                self.choosing = wimp.choose_file("Show Angus a file", several=True)
            except (ossys.Error, ossys.CallError):
                self.box("The file chooser could not be opened. Drop the file on Angus's window, or write its path.")

    def chosen(self, event):
        self.choosing.close()
        self.choosing = None
        if event["index"] > 0:
            self.show_files(event["text"].split("\n"))

    def take_out(self, n):
        del self.showing[n:n + 1]
        self.main.render()

    def typed(self, text, pasted):
        """The files whose paths the user typed in their message: (those read, a note of each that was not)."""
        files, notes, room = [], [], self.room()
        paths, named = actions.given(text, pasted)
        if named:
            notes.append("A file is named in this message, and was not read: Angus reads a path only where you typed the message yourself, as pasted text may name a file you did not mean. "
                         "To show it the file, drop it on this window or press Show a file...")
        for path in paths:
            if any(f["path"] == path for f in self.showing):
                continue
            try:
                if len(self.showing) + len(files) >= actions.FILES_MOST:
                    raise actions.Refused(f"At most {actions.FILES_MOST} files go with one message.")
                files.append(actions.show_file(path, room))
                room -= files[-1]["chars"]
            except actions.Refused as e:
                # (A path of the system's may be only spoken of: nothing is said of one that is no text file.)
                if path.startswith("/home/"):
                    notes.append(f"Not read: {a.one_line(path, 200)}. {e}")
        return files, notes

    def pasted(self):
        """Whether anything in the message was pasted, or put there otherwise than by typing. What cannot be known counts as yes."""
        try:
            return self.main.window.was_pasted("message") is not False
        except (ossys.Error, ossys.CallError, AttributeError):
            return True

    def send(self, text, pasted=True):
        if self.work or not text.strip():
            return self.showing and not self.work and self.box("Write what Angus is to do with what you show it, then press Send.")
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        if other := [f for f in self.showing if f.get("to", self.giving()) != self.giving()]:
            # (What was agreed to was that one is given it, and no other.)
            self.showing = [f for f in self.showing if f not in other]
            self.main.render()
            return self.box(f"You let {other[0]['to']} be given the text of a window, and another model answers now, so it was taken out. Show the window again if this one may have it.")
        if self.ready(lambda: self.send(text, pasted)):
            files, notes = self.typed(text.strip(), pasted)
            files = [*({k: v for k, v in f.items() if k != "to"} for f in self.showing), *files]
            who = a.Provider(None, self.settings).who if self.settings["provider"] != "inside" else a.Inside.who
            try:
                for f in files:
                    self.record.write("shown", a.one_line(f["path"], 1000) or f"a window of {f['program']}", f"{f['size']:,} bytes, {f['chars']:,} characters given to {who}")
                self.talk.add("user", text.strip(), **{k: v for k, v in (("files", files), ("notes", notes)) if v})
            except OSError as e:
                return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
            self.showing, self.unread = [], ""
            self.main.bar(empty=True)
            self.ask(ready=True)

    def ready(self, go):
        """True if a question may be asked now; else the user is told, or asked, and `go` is done if they agree."""
        limit = self.settings["daily_limit"]
        # (The whole conversation goes with each question: a file shown to one model is not to reach another unseen.)
        who = a.Provider(None, self.settings).who if self.settings["provider"] != "inside" else ""
        had = [m for m in self.talk.messages if m.get("files") and (to := self.talk.went_to(m)) and who not in to]
        if who and had and (self.talk.name, who) not in self.agreed:
            def agree(key=(self.talk.name, who)):
                self.agreed.add(key)
                go()
            self.box(f"This conversation holds what you showed to another model ({a.one_line(a.named(had[0]['files'][0]), 200)}). To go on with it sends all of it to {who}. "
                     "New begins a conversation without it.", f"Send to {who}"[:40], agree)
            return False
        if self.settings["provider"] == "inside":
            wanted = localmodel.chosen()
            if wanted.here() or self.fetch is wanted:
                return True
            facts = "\n".join(f"{name}: {what}" for name, what in wanted.facts)

            def yes():
                self.fetch = wanted
                go()
            self.box(f"The model inside OSSys is not here yet.\n\n{facts}\n\nDownload it now?", "Download", yes)
            return False
        if limit and self.used.today() >= limit:
            self.box(f"Today's limit of {limit:,} tokens is reached ({self.used.today():,} used), so nothing was sent. It starts again at midnight. "
                     "To go on today, raise the limit in Configure.", "Open Configure", self.configure)
            return False
        return True

    fetch = None     # the model inside OSSys the user has said may be downloaded, until it is

    def within(self):
        """The model inside OSSys, the one chosen now: another held in memory is ended. (Not while it answers.)"""
        path = localmodel.chosen().path
        if self.inside and self.inside.path != path:
            self.inside.close()
            self.inside = None
        self.inside = self.inside or a.Inside(path)
        return self.inside

    def lacking(self):
        """The model to download first, None if it is here. (The answer to the question is used up.)"""
        fetch, self.fetch = self.fetch, None
        return fetch if fetch and not fetch.here() else None

    def ask(self, ready=False):
        """Asks for an answer to the conversation's last message."""
        if self.work or not self.talk.messages or self.talk.messages[-1]["role"] != "user":
            return
        if not ready:
            self.look()
            if self.settings["provider"] == "none":
                return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
            if not self.ready(self.ask):
                return
        if self.settings["provider"] == "inside":
            model = self.within()
        else:
            model = a.Provider(self.asker, self.settings)
        self.why.pop(self.talk.name, None)
        limit = self.settings["daily_limit"]
        try:
            self.talk.asking(model.who)
        except OSError as e:
            return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
        self.work = Work(self, self.talk, model, self.lacking(), max(0, limit - self.used.today()) if limit else None)
        self.work.note = "Asking..."
        self.work.start()
        self.main.follow = True
        self.main.render("#end")

    def test(self):
        """Test the speed: from the icon's menu, or from Configure."""
        self.show()
        self.look()
        if self.settings["provider"] != "inside":
            return self.box("This tests the model inside OSSys, which is not the one chosen in Configure.", "Open Configure", self.configure)
        if self.work:
            return self.box("Angus is busy. Test the speed when it has finished, or press Stop first.")
        if not self.ready(self.test):
            return
        self.work = Test(self, self.history.new(), self.within(), self.lacking())
        self.work.note = "Testing..."
        self.work.start()
        self.main.render()

    def tested(self, result):
        if result["end"] == "tested":
            self.box("\n".join(localmodel.described(result["tested"], localmodel.option(localmodel.CHOICE))))
        elif result["end"] == "failed":
            self.box(str(result["why"]))
        try:
            wimp.offer_file(TEST, "angus-configure")     # (its pane shows what was found)
        except (ossys.Error, ossys.CallError):
            pass

    def mine(self):
        """The number of Angus's window, or None if there is none or the user is writing in it. (Called by a Work's thread.)"""
        main = self.main
        return None if main is None or main.typed() else main.id

    def choices(self):
        """What the user chose in Configure that Angus may do, by name, as it is now: the ticks, and when each kind of action asks. (Called by a Work's thread.)"""
        return {**{c["name"]: c["on"] for c in self.asker.choices()}, **{r["name"]: r["asking"] for r in self.asker.rules()}}

    def take_back(self, key=None):
        """A yes that was to count until Angus quits is taken back, or all of them: at once, whatever the record says."""
        gone = [words for k, words, _ in self.session.now() if key in (None, k)]
        self.session.end(key)
        try:
            for words in gone:
                self.record.write("taken", a.one_line(words, 1000))
        except OSError as e:
            self.box(f"It was taken back, but the record of actions could not be written: {e.strerror or e}.")
        if self.main:
            self.main.render()

    def show_yeses(self):
        self.all_yeses = True
        self.main.render()

    def put_back(self, key):
        """What the user pressed Put back on: not asked about again, and not done over what was changed since."""
        try:
            said = self.kept.put_back(self.desk, key)
            self.record.write("back", a.one_line(said, 1000))
        except actions.Refused as e:
            self.box(f"Not put back.\n\n{e}")
        except OSError as e:
            self.box(f"It was put back, but the record of actions could not be written: {e.strerror or e}.")
        self.refresh()

    def delete_kept(self):
        """(The user's own press, so asked in a box of Angus's own.)"""
        n, size = self.kept.size()

        def yes():
            self.kept.drop_all()
            self.refresh()
        self.box(f"Delete what Angus keeps of {'the one change' if n == 1 else f'all {n} changes'} listed, the old contents of your files among it ({actions.size_words(size)})?\n\n"
                 "Your files stay as they are now. None of these changes can be put back afterwards.", "Delete", yes)

    def undo(self, done):
        if self.work is None and self.main:
            try:
                done.undo(self.main.id)
            except (ossys.Error, ossys.CallError, OSError):
                self.box("Not every window could be put back.")
            self.main.render()

    def see(self, title, parts):
        w = Sent(self, title, parts)
        self.sheets[w.id] = w

    def open_record(self):
        if self.recorded is None:
            self.recorded = record.View(self.asker, self.record_cleared)
        else:
            self.recorded.front()
        self.recorded.render()

    def record_cleared(self):
        """(Called by the record's own thread, once the user has answered.)"""
        self.cleared = True
        self.wake()

    # -- The user elsewhere --

    def away(self):
        """Whether the user is not looking at Angus: "hidden" (OSSys is not in view), "elsewhere" (in another window), its window closed among them), or "". (Called by a Work's thread too.)"""
        main = self.main
        try:
            if not self.desk.room()["seen"]:
                return "hidden"
            return "" if main is not None and any(w["id"] == main.id and w["focused"] for w in self.desk.windows()) else "elsewhere"
        except (LookupError, ossys.Error, ossys.CallError):
            return ""

    @staticmethod
    def notify(summary, body):
        try:
            wimp.notify(summary, body)
        except (ossys.Error, ossys.CallError):
            pass

    def ended(self, work, result, steps):
        """The end of a longer task is told to a user who is elsewhere: general words, nothing of what it was about."""
        if (steps or self.main is None or time.monotonic() - work.begun >= LONG) and result["end"] != "stopped" and self.away():
            self.notify("Angus has finished" if result["end"] == "stop" else "Angus has stopped", f"{plan.count(steps)}." if steps else "Its answer is in its window.")

    def stop(self):
        work = self.work
        if work and not work.halt.is_set():
            work.halt.set()
            work.model.halt()
            if work.actions:
                work.actions.withdraw()
            work.note = "Stopping..."
            # (A provider that has not begun to answer cannot be hurried: its thread is left to end by itself.)
            # (Nor one whose command is ended now: what that changed is looked at first, and then said.)
            if isinstance(work.model, a.Provider) and not work.actions.running:
                self.finish(work, {"text": work.text, "end": "stopped", "left_out": 0, "used": 0, "why": None})
            elif self.main:
                self.main.status()

    def finish(self, work, result):
        """An answer's end: kept, counted, shown."""
        if isinstance(work, Test):
            work.over, self.work, self.last = True, None, time.monotonic()
            if self.main:
                self.main.render()
                self.tested(result)
            else:
                self.let_go()
            return
        if result["used"]:
            self.used.add(result["used"])
        if work.over:
            return self.main and self.main.status()
        work.over, self.work, self.last = True, None, time.monotonic()
        if result["end"] == "failed":
            self.why[work.talk.name] = result["why"]
        did, steps = work.did(), work.actions.plan.ended(result["end"]) if work.actions else []
        self.ended(work, result, steps)
        if result["text"].strip() or did or steps or result["end"] == "refused":
            more = {k: v for k, v in (("left_out", result["left_out"]), ("end", result["end"] if result["end"] in ENDS else ""), ("did", did), ("plan", steps), ("unable", result.get("unable")), ("note", result.get("note"))) if v}
            try:
                m = work.talk.add("assistant", result["text"], model=a.one_line(self.settings["model"] or work.model.who, 80), **more)
                if work.actions and work.actions.before:
                    self.undos = {id(m): work.actions}   # (the last arrangement alone, while the program runs)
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
        while not self.windows.empty():
            self.window_given(*self.windows.get())
        if self.cleared:
            self.cleared = False
            if self.recorded:
                self.recorded.render()
        if self.work and self.main:
            if self.work.note:
                self.main.status()
            elif self.work.fresh and time.monotonic() - self.shown >= SHOW_EVERY:
                self.work.fresh = False
                self.main.render()
                self.shown = time.monotonic()
        if self.inside and not self.work and time.monotonic() - self.last > IDLE:
            self.let_go()

    # -- Conversations --

    def new(self):
        self.show()
        self.talk, self.showing, self.unread = self.history.new(), [], ""
        self.main.follow = True
        self.main.render("#end")

    def open(self, name):
        try:
            # (One being answered is the very object the answer is added to.)
            self.talk = self.work.talk if self.work and self.work.talk.name == name else self.history.open(name)
            self.showing, self.unread = [], ""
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
                if work.actions:
                    work.actions.withdraw()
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
        for w in (self.main, self.talks, self.changed):
            if w:
                w.render()

    # -- Windows --

    def show(self):
        if self.main is None:
            self.look()
            self.main = Main(self)
            self.main.bar()
            self.main.render("#end")
        else:
            self.main.front()

    def icon(self):
        """The icon says that Angus works, and how far it is: its window may be closed. Its menu has Stop."""
        steps = self.work.plan() if self.work else []
        now = "" if not self.work else f"{sum(s['state'] == 'done' for s in steps)} of {len(steps)} done" if steps else "Working..."
        if now != self.busy:
            self.busy = now
            self.tb.set("icon", "text", now or "Angus")
            self.tb.entry("icon-menu", "stop", greyed=not self.work)

    def dropped(self):
        """Something was dragged here out of an application: only its name was offered, which any program can do, so it is not read; and the user is told what to do instead."""
        self.show()
        self.unread = ("What was dragged from an application here was not read: Angus reads only files that you show it. Save it in a folder first, then drop the file "
                       "from that folder on this window, or press Show a file... For the text in a window, press Show a window...")
        self.main.follow = True
        self.main.render("#end")

    def show_talks(self):
        if self.talks is None:
            self.talks = Talks(self)
        else:
            self.talks.front()
        self.talks.render()

    def show_changes(self):
        if self.changed is None:
            self.changed = Changes(self)
        else:
            self.changed.front()
        self.changed.render()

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
        """A link in an answer, pressed: the page asks, showing the address whole, as an address can carry words of the user's out."""
        def ask():
            try:
                actions.ask_page("open-address", {"address": actions.web_address(url)}).answer()
            except (actions.Refused, ossys.Error, ossys.CallError, LookupError):
                pass
        threading.Thread(target=ask, daemon=True).start()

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
            text = self.main.typed()
            if self.work:
                self.main.status()
            else:
                self.send(text, self.pasted())
        else:
            {"stop": self.stop, "new": self.new, "talks": self.show_talks, "show": self.choose, "window": self.show_window}.get(name, lambda: None)()

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        e = self.tb.event(event)
        if e is None:
            return
        if e.name:
            do = {"main": self.show, "new": self.new, "stop": self.stop, "talks": self.show_talks, "show": self.choose, "window": self.show_window, "record": self.open_record, "changes": self.show_changes, "test": self.test, "configure": self.configure, "help": self.help, "quit": self.leave}.get(e.name)
            return do and do()
        win = next((w for w in (self.main, self.talks, self.changed, self.recorded) if w and w.id == target), None)
        if kind == "file-offered":
            # (Any program may offer anything here: what is offered so is never taken for a file the user shows.)
            if event["text"] == WAKE:
                self.woken = False
            elif event["text"] == TEST:
                self.test()
            elif event["text"] == "/":
                self.show()     # (Angus started again)
            else:
                self.dropped()
        elif kind == "item-drop" and event["index"] != -2 and target not in self.sheets:
            if paths := [line for line in event["text"].split("\n") if line.startswith("/")]:
                self.show_files(paths)
        elif kind == "file-chosen" and self.choosing is not None and target == self.choosing.id():
            self.chosen(event)
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "form-button" and win is self.main and win:
            self.button(event["text"])
        elif kind == "key-press" and event["text"] == "Escape" and win is self.main and win:
            # (As Stop; not while something is written in the field, and the page keeps Escape for its own question and an open menu.)
            if self.work and not self.main.typed():
                self.stop()
        elif kind == "window-menu" and win:
            self.tb.show_menu("icon-menu", win.id)
        elif kind == "window-focus" and win and win is self.main and not self.work:
            # (Configure may have been used meanwhile.)
            had = self.settings
            self.look()
            if had != self.settings:
                win.render()
        elif kind in ("close-request", "window-closed") and target in self.sheets:
            self.sheets.pop(target).close()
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
        elif win is self.changed:
            self.changed = None
        elif win is self.recorded:
            self.recorded = None
        elif win is self.main:
            # (A task goes on: the icon shows it, and its menu has Stop.)
            self.main = None
            if not self.work:
                self.let_go()

    def loop(self):
        while True:
            wait = -1
            if self.work and self.main and self.work.fresh and not self.work.note:
                wait = int(SHOW_EVERY * 1000)
            elif self.inside and not self.work:
                wait = max(1000, int((self.last + IDLE - time.monotonic()) * 1000) + 100)
            event = wimp.poll(wait)
            if event["kind"] != "none":
                self.handle(event)
            self.drain()
            self.icon()


def main():
    # If Angus is already running, it shows its window and this one has nothing to do.
    test = sys.argv[1:] == ["--test"]
    if wimp.offer_file(TEST if test else "/", CLAIM):
        return
    app = Angus()
    app.show()
    if test:
        app.test()
    app.loop()


if __name__ == "__main__":
    main()
