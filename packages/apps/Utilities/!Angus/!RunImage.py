#!/bin/python
"""!Angus: OSSys's assistant: a conversation with a language model (ADR 0170), which the user may show a file, and which may
look at the list of windows, arrange them, read files, open things and change files and settings, most of it only once the user
has said yes (ADR 0171: all of it, with its checks, is actions.py; what this and the command angus both do, talking.py; what it changes, and Put back, changes.py; a longer request's plan, plan.py;
the record of it all, record.py). Of the models inside OSSys some look, read and open (within.py); the others only talk.

One window: the conversation, with a field of several lines below it to write in (Return or Send; Stop while an answer comes), Show a
file (or drop one on the window, or write its path), New, and Conversations, a second window with those kept: a click on
a title opens it to go on with, and each can be renamed or deleted, or all of them deleted. Closing the window stops nothing:
the icon shows that Angus works, and its menu has Stop.

The model is chosen in Configure (Angus), which alone can set the key. This program asks through the Net module, which adds
the key and chooses the address: it cannot read the key. Or it is the model inside OSSys, which is held in memory while
the window is open and let go when it closes or after ten minutes without a question.

An answer is read by a thread, which wakes this one by offering it a pseudo-file ("angus:wake"), as !Chat does. What a model
writes goes into the document only through anguslib.esc and anguslib.render, and a link's target is a number into a table
kept here, never text of the model's; no picture is fetched (one that the user shows is drawn from what is sent of it).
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
import ask  # noqa: E402
import changes  # noqa: E402
import plan  # noqa: E402
import quick  # noqa: E402
import record  # noqa: E402
import results  # noqa: E402
import talking  # noqa: E402
import within  # noqa: E402
import ossys  # noqa: E402
from ossys import localmodel, toolbox, wimp  # noqa: E402

esc = a.esc
BASE = "/angus/doc"
CLAIM, WAKE, TEST, ASK = "angus-app", "angus:wake", "angus:test", "angus:ask"     # (TEST: Configure asks for the speed to be tested. ASK: the Ask bar's key was pressed, as Tasks says)
HELP = "/apps/Docs/Angus.html"
SECTION = "/apps/!Configure/Sections/Angus.json"
IDLE = 600          # seconds after which the model inside OSSys is let go
TURNS = "◐◓◑◒"     # (a document has no moving pictures: its mark turns once a second)
SHOW_EVERY = 0.25   # seconds between two showings of an answer as it comes
LONG = 15           # seconds after which an answer's end is told to a user who is in another window (or it had a plan)
_started = []


def start(argv):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    _started[:] = [p for p in _started if p.poll() is None]
    _started.append(subprocess.Popen(argv, cwd="/home", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))


class Test(talking.Work):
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


def pictured(x):
    """What a file or an action gave as pictures, as a part of what Sent shows."""
    return [("As the model is given it", x["pictures"])] if x.get("pictures") else []


class Sent(Window):
    """Exactly what was sent, or what an action was asked and answered: a window to read, with nothing to press in it. `parts`: each a heading, and its text or its pictures."""

    def __init__(self, app, title, parts):
        super().__init__(app, a.one_line(title, 80))
        self.window.set_document("".join(f"<p><b>{esc(head)}</b></p>" + (f"<pre>{esc(text)}</pre>" if isinstance(text, str) else "".join(
            f"<p><img src=\"data:image/jpeg;base64,{esc(p['data'])}\" width=\"{int(p['width'])}\" alt=\"The picture that is sent\"></p>" for p in text)) for head, text in parts), BASE, "")


class Main(Window):
    def __init__(self, app):
        super().__init__(app, "Angus")
        self.window.set_help("Angus: write in the field at the bottom and press Return.")
        self.answering, self.follow, self.at, self.line = None, True, 0, ""

    def typed(self):
        return dict(self.window.get_values()).get("message", "")

    def bar(self, empty=False, value=""):
        """The field and the buttons. What is being written stays as it is, but once it was sent (`empty`)."""
        self.answering = bool(self.app.work or self.app.reading)
        wimp.set_bottom_bar(self.window, [
            {"kind": "field", "name": "message", "label": "Write to Angus", "value": value, "options": ["lines", "focus", *([] if empty or value else ["keep"])]},
            {"kind": "button", "name": "stop" if self.answering else "send", "label": "Stop" if self.answering else "Send"},
            {"kind": "button", "name": "show", "label": "Show a file..."},
            {"kind": "button", "name": "window", "label": "Show a window..."},
            {"kind": "button", "name": "new", "label": "New"},
            {"kind": "button", "name": "talks", "label": "Conversations"},
            *([{"kind": "tick", "name": "think", "label": "Think first", "value": "on" if self.app.think_first() else "off"}] if self.app.may_think() else []),
            *([{"kind": "choice", "name": "level", "label": "Thinks", "value": dict(level[0]).get(level[1], ""), "options": [t for _, t in level[0]]}] if (level := self.app.level()) else [])])

    def web_link(self, url, label):
        return self.href(label, lambda: self.app.open_web(url))

    def render(self, at=None):
        app, talk = self.app, self.app.talk
        self.links = {}
        parts, back = [], None
        if not talk.messages:
            parts.append(self.welcome())
        for m in talk.messages:
            back = next((b[1:] for b in reversed(app.backs) if b[0] is m), back)
            parts.append(self.said(m, back))
        work = app.work if app.work and app.work.talk is talk else None
        if work:
            parts.append(f"<p><b>Angus</b></p>{self.done(work.did(), steps=work.plan())}{a.render(work.text, self.web_link)}<p><i>{esc(self.working())}</i></p>")
        elif talk.messages and talk.messages[-1]["role"] == "user":
            again = self.href("Try again", app.ask)
            why = app.why.get(talk.name)
            setup = f" &nbsp; {self.href('Configure...', app.configure)}" if why and why.setup else ""
            parts.append(f"<p><i>{esc(why) if why else 'This was not answered.'}</i></p><p>{again}{setup}</p>{self.again_with()}")
        for n, f in enumerate(app.showing):
            see = self.href("See it", lambda f=f: app.see_shown(f))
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
        self.at, self.line = now, self.working()
        self.window.set_document("".join(parts) + '<p id="end"></p>', BASE, at or ("#end" if self.follow else str(now)))
        title = talk.title or "New conversation"
        self.window.set_title(f"{a.one_line(title)} - Angus")
        if self.answering != bool(app.work or app.reading):
            self.bar()
        self.status()

    def working(self):
        """The line below what has come of an answer, while it comes: a mark that turns, what it is at, and for how long. "" if none comes here."""
        work = self.app.work
        if not work or work.talk is not self.app.talk or isinstance(work, Test):
            return ""
        t = int(time.monotonic() - work.begun)
        doing = ("Waiting for your answer" if work.waiting else work.note or work.working() or (("Writing the answer (decode)" if getattr(work.model, "free", False) else "Writing") if work.text else "Working")).rstrip(".")
        return f"{TURNS[t % len(TURNS)]} {doing}... {f'{t // 60} min {t % 60} s' if t >= 60 else f'{t} s'}"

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
                    "your own; one on a computer of yours, by OSSys Helper; or the small one that runs inside OSSys, which sends nothing anywhere.</p>"
                    f"<p>{self.href('Choose in Configure...', app.configure)} &nbsp; {self.href('Help', app.help)}</p>")
        if app.settings["provider"] == "inside" and app.may_act():
            may = ("When you ask, this model can look in a folder, read a file, look at the list of your windows and open applications and documents: nothing else. OSSys asks you first where you chose so in Configure, "
                   "and stops the model after five actions. Each thing it does is a line here: press the line to see exactly what it was given.")
        elif app.settings["provider"] == "inside":
            may = "This model holds a conversation and nothing more: it sees a file only if you show it one, and cannot do anything on your computer."
        else:
            may = ("Angus can look at the list of your windows, arrange them, and open applications and documents, when you ask. For the rest OSSys asks you: "
                   "a yes to a folder, a website or an application counts until Angus quits, and what may change your files is asked about each time. You choose when it asks in Configure. It is given what is in a window only if you point at it. Each thing it does is a line here: press the line to see exactly what was sent.")
        return ("<h2>Angus</h2><p>Write in the field below and press Return; Shift and Return begin a new line. To show it a file, drop it on this window, press Show a file, or type its path: text, a PDF, an office document or a picture. Show a window gives it the text of one you point at.</p>"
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
            see += pictured(d)
            if isinstance(d.get("change"), str):
                see.append(("What went (-) and what came (+)", d["change"]))
            if isinstance(d.get("command"), str):
                see.insert(0, ("The command" if "\n" not in d["command"] else "The commands", d["command"]))
            if isinstance(d.get("files"), str):
                see.append(("Made (+), deleted (-) and changed (*)", d["files"]))
            # (Only what was read or found is said to be sent, on the line: "Opened letter.txt, sent to" would say that the file was.)
            out.append(f"<li><small>{self.href(esc(d['line'] + (to if d.get('sends') is True else '')), lambda see=see: self.app.see('What Angus did', see))}{self.back(d.get('kept'))}</small>{f"<pre>{esc(d['printed'])}</pre>" if isinstance(d.get('printed'), str) and d['printed'] else ''}</li>")
        return f"<ul>{''.join(out)}</ul>" if out else ""

    def back(self, key):
        """Beside the line of a change: Put back, or that it was."""
        may = self.app.kept.may(key) if key else ""
        return f" &nbsp; {self.href('Put back', lambda: self.app.put_back(key))}" if may == "yes" else " &nbsp; (put back)" if may == "back" else ""

    def uses(self, text, back, language=None):
        """Links for what can be done with an answer, or with a block of code in it (`language`: the word above it)."""
        app = self.app
        out = [self.href("Copy", lambda: wimp.set_clipboard(a.show(text))), self.href("Save...", lambda: app.save(text, language))]
        if back:
            out.append(self.href(f"Put in {esc(back[1])}", lambda: app.put_in(back[0], back[1], text)))
        return " &nbsp; ".join(out)

    def press(self, m):
        """What the last answer names that can be opened, in Angus's own words, each to be pressed."""
        found = self.app.things(m)
        rows = "".join(f"<li><small>{self.href(esc(quick.shown(t.does, 1200)), lambda t=t: self.app.press(t))}{' (OSSys asks first)' if t.asks else ''}</small></li>" for t in found)
        return f"<p><small>Named here, and on this computer:</small></p><ul>{rows}</ul>" if rows else ""

    def said(self, m, back=None):
        when = time.strftime("%d %b %Y, %H:%M", time.localtime(m["at"]))
        if m["role"] == "user":
            shown, to = [], self.app.talk.went_to(m)
            for f in m.get("files") or ():
                see = [("Sent, with your words", a.content(m)), *pictured(f)]
                line = f"Read {actions.file_words(f)}, " + (f"sent to {', '.join(to)}" if to else "not sent yet")
                shown.append(f"<li><small>{self.href(esc(line), lambda see=see: self.app.see('What was sent', see))}</small></li>")
            shown += [f"<li><small>{esc(n)}</small></li>" for n in m.get("notes") or () if isinstance(n, str)]
            return (f"{'' if m is self.app.talk.messages[0] else '<hr>'}<p><b>You</b> <small>{esc(when)}</small></p><p>{esc(m['text']).replace(chr(10), '<br>')}</p>"
                    + (f"<ul>{''.join(shown)}</ul>" if shown else ""))
        uses = self.uses(m["text"], back) if m["text"].strip() else ""
        by = esc(a.one_line(m.get('model', ''), 80)) + (", for code" if m.get("code") is True else "") + (", thinking first" if m.get("think") is True else "") + esc(self.thought(m)) + (", asked again" if m.get("again") is True else "")
        out = [f"<p><b>Angus</b> <small>{by} &nbsp; {uses}</small></p>",
               self.done(m.get("did") or (), self.app.undos.get(id(m)), m.get("plan") or ()),
               f"<p><small>{within.NO_FILE if m['nothing'] == 'files' else within.NOTHING}</small></p>" if m.get("nothing") else "",
               a.render(m["text"], self.web_link, code=lambda text, word: f"<p><small>{self.uses(text, back, word)}</small></p>")]
        if m is self.app.talk.messages[-1]:
            out.append(self.press(m))
        if m.get("left_out"):
            n = m["left_out"]
            out.append(f"<p><small><i>This conversation is long: the oldest {n} message{'s were' if n > 1 else ' was'} not sent with this question, so the model did not know of {'them' if n > 1 else 'it'}.</i></small></p>")
        if m.get("unable"):
            out.append("<p><small><i>This model could only talk: by the way Angus asks it, it does not take actions.</i></small></p>")
        if isinstance(m.get("note"), str):
            out.append(f"<p><small><i>{esc(m['note'])}</i></small></p>")
        if m.get("end") in talking.ENDS:
            out.append(f"<p><small><i>{talking.ENDS[m['end']]}</i></small></p>")
        if cost := a.cost_words(m.get("cost")):
            out.append(f"<p><small>{esc(cost)}</small></p>")
        if m is self.app.talk.messages[-1] and m["role"] == "assistant" and not self.app.work:
            out.append(self.again_with())
        return "".join(out)

    def thought(self, m):
        """How long the model was told to think, in words."""
        o = a.levels(m.get("model")) if isinstance(m.get("model"), str) and m.get("level") else None
        return f", thinking {dict(o['values']).get(m['level'], m['level']).lower()}" if o else ""

    def again_with(self):
        """The models the last question may be asked again with, each to be pressed."""
        said = [self.href(esc(title), lambda n=n, think=think: self.app.ask_again(n, think)) for n, title, think in self.app.others()[:10]]
        return f"<p><small>Ask again with: {' &nbsp; '.join(said)}</small></p>" if said else ""

    def status(self):
        app = self.app
        if app.work:
            note = app.work.note or app.work.working() if app.work.talk is app.talk or isinstance(app.work, Test) else f"Angus is answering in another conversation: {a.one_line(app.work.talk.title, 40)}"
            # (Named while it works too, where it is not the one the line names at other times.)
            if app.work.talk is app.talk and isinstance(app.work.model, a.Provider) and app.work.model.model != app.settings["model"]:
                note += f" ({a.one_line(app.work.model.model, 60)}{', for code' if app.work.code else ''})"
        elif app.reading:
            note = "Reading what you show it..."
        else:
            note = app.where()
            limit, provider = app.settings["daily_limit"], app.settings["provider"]
            if provider not in ("none", "inside", "helper"):
                note += f" Used today: {app.used.today():,}{f' of {limit:,}' if limit else ''} tokens."
        size = self.app.talk.size()
        self.window.set_status(note + (f"\t{size}" if size else ""))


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


Bar = ask.window(Window)


class Doer:
    """What the Ask bar's rows do that needs the program: the user's own acts, so nothing is asked and nothing recorded; a setting can be put back."""

    def __init__(self, app):
        self.app, self.configure, self.browse, self.copy = app, app.configure, app.browse, wimp.set_clipboard

    def find(self, words):
        start(["/bin/python", "/apps/Utilities/!Find/!RunImage.py", "/home", words])

    def changed(self, label, old, new):
        self.app.kept.set(self.app.desk, label, old, new)
        if self.app.changed:
            self.app.changed.render()


class Angus(talking.Talker):
    def __init__(self):
        super().__init__()
        self.tb = toolbox.load(os.path.join(APP, "Res"))
        self.claim, self.receiving = wimp.claim_files([CLAIM]), wimp.receive_handed(["angus"])
        self.learnt = False
        self.main = self.talks = self.recorded = self.changed = self.choosing = self.busy = self.bar = None
        self.doer = Doer(self)
        self.boxes, self.sheets, self.undos, self.windows = {}, {}, {}, queue.SimpleQueue()
        self.woken, self.shown, self.cleared, self.all_yeses = False, 0, False, False
        self.saves, self.sends, self.pressing, self.pressed, self.named = {}, wimp.send_saves(), None, queue.SimpleQueue(), (None, None, [])

    def look(self):
        super().look()
        try:
            talking.say_whether(self.settings["provider"])
        except (ossys.Error, ossys.CallError):
            pass

    def room(self):
        return super().room() - sum(map(actions.weight, self.given))

    # -- The Ask bar --

    def ask_bar(self):
        if self.bar is None:
            self.look()
            self.bar = Bar(self)
        else:
            self.bar.again()

    def close_ask(self):
        if self.bar:
            self.bar.close()
            self.bar_gone()

    def bar_gone(self):
        """What was given to the bar and not asked about goes with it."""
        self.bar, self.given = None, []

    # -- What a program gives --

    def handed(self, event):
        """Something a program gave for the user: by its menu's Ask Angus, or its save icon let go here. It is only shown, with who gave it, and waits: it is
        sent with the user's own next question, by their Return, and never otherwise."""
        try:
            h = wimp.take_handed(event["index"])
        except (ossys.Error, ossys.CallError):
            return
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        in_bar = not h["dropped"] or self.bar is not None and event["target"] == self.bar.id
        if in_bar and self.bar is None:
            self.ask_bar()
        if self.reading:
            return self.box("Angus is still reading what you showed it before. Show it this again in a moment.")
        done = self.given_files if in_bar else self.shown_files
        paths = actions.files_handed(h)
        if paths is not None:
            return self.gather(paths, lambda files, others: done([{**f, "by": actions.giver(h)} for f in files], others))
        try:
            if len(self.showing) + len(self.given) >= actions.FILES_MOST:
                raise actions.Refused(f"At most {actions.FILES_MOST} things go with one message.")
            back = {"back": (event["index"], a.one_line(actions.clean(h["task"]), 40) or "the program")} if wimp.takes_reply(event["index"]) else {}
            done([{**actions.handed_over(h, self.room()), "to": self.giving(), **back}], [])
        except actions.Refused as e:
            self.box(f"This was not taken from {a.one_line(actions.clean(h['task']), 80) or 'the program'}: {e}")

    def given_files(self, files, others):
        """What was given to the bar is there to be seen, and to be asked about."""
        if self.bar is None:
            return self.shown_files(files, others)
        room = max(0, actions.FILES_MOST - len(self.showing) - len(self.given))
        others = [*others, *((f["path"], f"At most {actions.FILES_MOST} files go with one message.") for f in files[room:])]
        self.given += files[:room]
        self.bar.giving()
        if others:
            self.box("Not read:\n\n" + "\n\n".join(f"{a.one_line(path, 200)}\n{why}" for path, why in others[:6]))

    # -- What is done with an answer (results.py) --

    def opener(self):
        """The checks a press goes through: an action's own, for opening alone. (The user has just pressed in Angus's window, so what opens may have the keyboard.)"""
        pressed = results.Pressed(self.desk, self.record, lambda: self.main and self.main.id, self.choices, lambda: False, kept=self.kept, session=self.session)
        pressed.section = self.configure
        return pressed

    def things(self, m):
        """What an answer names that can be opened. Looked for once, and again when the rules it says something of have changed."""
        try:
            rules = self.choices()
            if self.named[0] is not m or self.named[1] != rules:
                self.named = (m, rules, results.things(self.opener(), m["text"], m.get("did") or (), quick.Known(self.desk, {}).get("sections")))
            return self.named[2]
        except (OSError, ossys.Error, ossys.CallError, LookupError):
            return []

    def press(self, thing):
        """A thing in an answer is pressed. By a thread, since the page may ask."""
        if self.pressing or self.work:
            return self.box("Angus is still busy with something else.")
        opener = self.opener()

        def work():
            try:
                why = thing.press(opener)
            except Exception as e:  # (a fault of ours is said, not lost with the thread)
                why = f"It did not work ({type(e).__name__})."
            self.pressed.put((thing, why))
            self.wake()
        self.pressing = threading.Thread(target=work, daemon=True)
        self.pressing.start()

    def export(self, talk=None):
        """Export a conversation, all of it, as a Markdown file: the save box."""
        talk = talk or self.talk
        if not talk.messages:
            return self.box("There is nothing in this conversation to export yet.")
        self.save(results.export(talk), name=results.export_name(talk.title))

    def save(self, text, language=None, name=None):
        box = wimp.create_save("Save as", name or results.save_name(language), "file_txt")
        self.saves[box.id()] = (box, text)

    def saved(self, event):
        """The save box's icon was let go somewhere, or a path typed in it."""
        path, target = event["text"], event["target"]
        if not path.startswith("/"):
            return event["kind"] == "save-typed" and self.box("To save, drag the icon to a directory window, or type a full path such as /home/answer.md.")
        box, text = self.saves.pop(target)
        if event["kind"] == "item-sent" and wimp.save_through(event["index"], results.plain(text).encode("utf-8", "replace")):
            return box.close()      # (straight to another program)

        def write(over):
            try:
                if not results.save(path, text, over):
                    self.box(f"There is already something called {a.one_line(path, 300)}. Replace it?", "Replace", lambda: write(True))
            except OSError as e:
                self.box(f"It could not be saved as {a.one_line(path, 300)}: {e.strerror or e}.")
        write(False)
        box.close()

    def put_in(self, number, program, text):
        """Put in Edit: the text goes back to the program it was asked about, which changes its document. The user's own press, on what they see, so it is not asked about."""
        try:
            wimp.hand_back(number, a.show(text))
        except (ossys.Error, ossys.CallError):
            self.box(f"{program} is no longer there to take it. Copy copies it.")

    def see_shown(self, f):
        self.see("Goes with your next message", [(f"{a.named(f)}{', ' + f['part'] if f.get('part') else ''}", f["text"]), *pictured(f)])

    def take_out_given(self, f):
        self.showing, self.given = [g for g in self.showing if g is not f], [g for g in self.given if g is not f]
        if self.bar:
            self.bar.giving()
        self.render()

    def asks(self, text):
        """The row that asks: at the foot, and the only one for a question."""
        if self.settings["provider"] == "none":
            return quick.Row("ask", "Questions need a model: choose one in Configure...", "none is chosen", self.configure)
        try:
            pasted = self.bar.window.was_pasted("ask") is not False
        except (ossys.Error, ossys.CallError, AttributeError):
            pasted = True
        return quick.Row("ask", "Ask Angus" if text == self.bar_text() else f"Ask Angus: {text}", f"sent{self.to_whom()}" if self.to_whom() else "the model inside OSSys: nothing is sent", lambda: self.question(text, pasted))

    def bar_text(self):
        return self.bar.asking.text if self.bar else ""

    def do_row(self, row):
        if row.kind == "ask" and self.settings["provider"] != "none":
            self.showing, self.given = [*self.showing, *self.given], []      # (what was given goes with it, as the bar said)
        self.close_ask()        # (first, so that what a row opens has the keyboard, and not the window it goes back to)
        try:
            row.do()
        except (actions.Refused, OSError, ossys.Error, ossys.CallError, LookupError) as e:
            self.box(f"Not done: {row.does}.\n\n{getattr(e, 'strerror', None) or e}")

    def question(self, text, pasted):
        """A question typed in the bar: in the conversation that is open, else in a new one."""
        if self.main is None and not self.work:
            showing = self.showing
            self.new()
            self.showing = showing
        self.show()
        if self.work or self.reading:
            if self.main.typed().strip():
                return self.box("Angus is still busy with what was asked before, and something is written in its field already. This was not asked:\n\n" + a.one_line(text, 300))
            self.main.bar(value=text)
            return self.box("Angus is still busy with what was asked before. Your question is in its field: press Return there when it has finished.")
        self.send(text, pasted)

    # -- What the user shows --

    def show_files(self, paths):
        """Files the user dropped or chose: read now, sent with the next message. (Never called for what a program or a model says.)"""
        self.look()
        self.unread = ""
        self.show()
        if self.reading:
            return self.box("Angus is still reading what you showed it before. Show it this again in a moment.")
        self.gather(paths, self.shown_files)

    def shown_files(self, files, others):
        self.showing += files
        self.show()
        self.main.follow = True
        self.main.render("#end")
        if self.bar:
            self.bar.giving()
        if others:
            self.box("Not read:\n\n" + "\n\n".join(f"{a.one_line(path, 200)}\n{why}" for path, why in others[:6]))

    def show_window(self):
        """The user is to point at a window, in the page's own way: what they let be given goes with the next message, as a file does."""
        self.show()
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        most = min(self.room(), actions.POINTED_MOST)
        if len(self.showing) >= actions.FILES_MOST or most < 200:
            return self.box("There is no room left for it with this message.")
        to, room, model, left = self.giving(), self.room(), self.answers(), self.left()

        def ask():
            try:
                w = actions.point_page(to, most, actions.documents.sight(model, room, lambda: left)).answer()
                said = (to, w and actions.window_shown(w, self.choices().get("window-titles") is True), "")
            except actions.Refused as e:
                said = (to, None, str(e))
            except (ossys.Error, ossys.CallError, LookupError) as e:
                said = (to, None, f"You could not be asked for a window ({getattr(e, 'code', None) or type(e).__name__}).")
            self.windows.put(said)
            self.wake()
        threading.Thread(target=ask, daemon=True).start()

    def window_given(self, to, f, why):
        if f:
            self.showing.append({**f, "to": to})
            self.show()
            if self.bar:
                self.bar.giving()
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
        if self.bar:
            self.bar.giving()
        self.main.render()

    def pasted(self):
        """Whether anything in the message was pasted, or put there otherwise than by typing. What cannot be known counts as yes."""
        try:
            return self.main.window.was_pasted("message") is not False
        except (ossys.Error, ossys.CallError, AttributeError):
            return True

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

    def render(self):
        if self.main:
            self.main.render()
        elif not self.work:
            self.let_go()

    def follow(self):
        self.main.follow = True
        self.main.render("#end")

    def status(self):
        if self.main:
            self.main.status()

    def emptied(self):
        self.main.bar(empty=True)

    def arranged(self, m, done):
        self.undos = {id(m): done}     # (the last arrangement alone, while the program runs)

    def finish(self, work, result):
        if not isinstance(work, Test):
            super().finish(work, result)
            if self.talks:
                self.talks.render()
            return
        work.over, self.work, self.last = True, None, time.monotonic()
        self.render()
        if self.main:
            self.tested(result)

    def mine(self):
        """The number of Angus's window, or None if there is none or the user is writing in it. (Called by a Work's thread.)"""
        main = self.main
        return None if main is None or main.typed() else main.id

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

    def place(self):
        return self.main and self.main.id

    def ended(self, work, result, steps):
        """The end of a longer task is told to a user who is elsewhere: general words, nothing of what it was about."""
        if (steps or self.main is None or time.monotonic() - work.begun >= LONG) and result["end"] != "stopped" and self.away():
            self.notify("Angus has finished" if result["end"] == "stop" else "Angus has stopped", f"{plan.count(steps)}." if steps else "Its answer is in its window.")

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
        self.gathered()
        while not self.pressed.empty():
            _, why = self.pressed.get()
            self.pressing = None
            if why and why != "The user said no.":
                self.box(f"Not opened. {why}")
            self.named = (None, None, [])
            if self.main:
                self.main.render()
        if self.bar:
            self.bar.later()
        while not self.windows.empty():
            self.window_given(*self.windows.get())
        if self.cleared:
            self.cleared = False
            if self.recorded:
                self.recorded.render()
        if self.work and self.main:
            if self.work.note:
                self.main.status()
            # (For the turning mark alone, not while the user has text selected: showing it again would lose that.)
            if time.monotonic() - self.shown >= SHOW_EVERY and (self.work.fresh or self.main.working() != self.main.line and not self.main.window.selected_text()):
                self.work.fresh = False
                self.main.render()
                self.shown = time.monotonic()
        if self.inside and not self.work and time.monotonic() - self.last > IDLE:
            self.let_go()

    # -- Conversations --

    def reads(self):
        if self.main:
            self.main.bar()
            self.main.status()

    def new(self):
        self.give_up()
        self.show()
        self.talk, self.showing, self.unread = self.history.new(), [], ""
        self.main.bar()
        self.main.follow = True
        self.main.render("#end")

    def open(self, name):
        self.give_up()
        try:
            # (One being answered is the very object the answer is added to.)
            self.talk = self.work.talk if self.work and self.work.talk.name == name else self.history.open(name)
            self.showing, self.unread = [], ""
        except (OSError, ValueError):
            return self.box("That conversation is no longer there.")
        self.show()
        self.main.bar()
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

    def learn(self):
        """What OSSys Helper says may be set of its models, for the choice beside the field. (By a thread: the browser may be asking whether the site may reach this computer.)"""
        if self.settings["provider"] == "helper" and not a.Provider.OPTIONS:
            def work(p=a.Provider(self.asker, self.settings)):
                p.size()
                self.learnt = True
                wimp.offer_file(WAKE, CLAIM)
            threading.Thread(target=work, daemon=True).start()

    def show(self):
        if self.main is None:
            self.look()
            self.learn()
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

    def configure(self, section=SECTION):
        try:
            if not wimp.offer_file(section, "configure"):
                start(["/bin/python", "/apps/!Configure/!RunImage.py", section])
        except OSError as e:
            self.box(f"Configure could not be started: {e.strerror or e}.")

    def help(self):
        self.browse(HELP)

    def browse(self, page):
        try:
            start(["/bin/browse", page])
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
        self.give_up()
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
            if self.work or self.reading:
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
            do = {"main": self.show, "new": self.new, "stop": self.stop, "talks": self.show_talks, "export": self.export, "show": self.choose, "window": self.show_window, "record": self.open_record, "changes": self.show_changes, "test": self.test, "configure": self.configure, "help": self.help, "quit": self.leave}.get(e.name)
            return do and do()
        win = next((w for w in (self.bar, self.main, self.talks, self.changed, self.recorded) if w and w.id == target), None)
        if kind == "file-offered":
            # (Any program may offer anything here: what is offered so is never taken for a file the user shows.)
            if event["text"] == WAKE:
                self.woken = False
                if self.learnt:
                    self.learnt = False
                    self.reads()
            elif event["text"] == TEST:
                self.test()
            elif event["text"] == ASK:
                self.ask_bar()
            elif event["text"] == "/":
                self.show()     # (Angus started again)
        elif kind == "handed":
            self.handed(event)
        elif kind == "item-drop" and event["index"] != -2 and target not in self.sheets:
            if paths := [line for line in event["text"].split("\n") if line.startswith("/")]:
                self.show_files(paths)
        elif kind == "file-chosen" and self.choosing is not None and target == self.choosing.id():
            self.chosen(event)
        elif kind in ("item-sent", "save-typed") and target in self.saves:
            self.saved(event)
        elif kind in ("close-request", "window-closed") and target in self.saves:
            self.saves.pop(target)[0].close()
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif win and win is self.bar and kind in ("form-changed", "form-button", "key-press"):
            if kind == "form-changed":
                win.changed()
            elif kind == "key-press":
                win.key(event["text"])
            elif event["text"] == "cancel":
                self.close_ask()
            else:
                win.chosen()
        elif kind == "form-changed" and event["text"] == "think" and win is self.main and win:
            wimp.set_option(talking.THINK, dict(win.window.get_values()).get("think", "off"))
        elif kind == "form-changed" and event["text"] == "level" and win is self.main and win:
            if level := self.level():
                chosen = dict(win.window.get_values()).get("level")
                self.levels[self.talk.name] = next((v for v, t in level[0] if t == chosen), level[1])
        elif kind == "form-button" and win is self.main and win:
            self.button(event["text"])
        elif kind == "key-press" and event["text"] == "Escape" and win is self.main and win:
            # (As Stop; not while something is written in the field, and the page keeps Escape for its own question and an open menu.)
            if self.reading or self.work and not self.main.typed():
                self.stop()
        elif kind == "window-menu" and win:
            self.tb.show_menu("icon-menu", win.id)
        elif kind == "window-focus" and win and win is self.main and not self.work:
            # (Configure may have been used meanwhile.)
            had = self.settings
            self.look()
            if had != self.settings:
                self.learn()
                win.bar()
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
        if win is self.bar:
            win.gone.set()
            self.bar_gone()
        elif win is self.talks:
            self.talks = None
        elif win is self.changed:
            self.changed = None
        elif win is self.recorded:
            self.recorded = None
        elif win is self.main:
            # (A task goes on: the icon shows it, and its menu has Stop.)
            self.main = None
            self.give_up()
            if not self.work:
                self.let_go()

    def loop(self):
        while True:
            wait = -1
            if self.work and self.main:
                wait = int(SHOW_EVERY * 1000) if self.work.fresh else 1000
            elif self.inside and not self.work:
                wait = max(1000, int((self.last + IDLE - time.monotonic()) * 1000) + 100)
            event = wimp.poll(wait)
            if event["kind"] != "none":
                self.handle(event)
            self.drain()
            self.icon()


def main():
    # If Angus is already running, it shows its window and this one has nothing to do.
    # (--handed: a program's Ask Angus started it, and what was given waits in the Wimp for whoever receives it.)
    test, bar, given = (sys.argv[1:] == [f"--{w}"] for w in ("test", "ask", "handed"))
    if wimp.offer_file(TEST if test else ASK if bar else WAKE if given else "/", CLAIM):
        return
    app = Angus()
    if bar:
        app.ask_bar()
    elif not given:
        app.show()
    if test:
        app.test()
    app.loop()


if __name__ == "__main__":
    main()
