"""What Angus's window (!RunImage.py) and its command in the Terminal (angus) both do: the model chosen in Configure, a message sent
with what the user shows, the thread that asks and acts, and an answer's end, kept, counted and written down. How any of it looks is
theirs: `Talker` tells them by the few methods at its end."""

import queue
import threading
import time

import actions
import anguslib as a
import changes
import record
import ossys
from ossys import localmodel, wimp

ENDS = {"length": "The answer stopped here, at the most it may have. Ask Angus to go on.",
        "refused": "The model declined to answer this.", "stopped": "Stopped.",
        "actions": "Angus stopped here, as it was not to go on. Ask it to go on if there is more to do.",
        "refusals": "You said no twice, so Angus stopped here. Tell it what you want instead.",
        "budget": "Angus stopped here: today's limit of tokens is reached."}
TOLD_EVERY = 60     # seconds between two notices that a question waits, while OSSys is in view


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

    def working(self):
        """The step of the plan it is at, in words."""
        steps = self.plan()
        now = next((i for i, s in enumerate(steps, 1) if s["state"] == "now"), None)
        return f"Step {now} of {len(steps)}: {steps[now - 1]['text']}" if now else ""

    def answer(self):
        return a.converse(self.model, self.talk.messages, self.say, self.halt, self.actions, self.budget)


class Talker:
    """A conversation, and what it takes to go on with it."""

    HOW = "To show it the file, drop it on this window or press Show a file..."     # (said where a file was named in a message that was pasted)

    def __init__(self):
        self.asker = ossys.lookup("ossys:model/asker@0.4")
        self.history, self.used = a.History(), a.Used()
        self.work = self.inside = None
        self.talk, self.why, self.done, self.last = self.history.new(), {}, queue.SimpleQueue(), 0
        self.desk, self.record = actions.Desk(), record.Record(self.asker)
        self.showing, self.unread, self.agreed = [], "", set()
        self.kept, self.session = changes.Kept(), actions.Session()
        self.kept.room(0)     # (those past their days go, though nothing is changed today)
        self.look()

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

    def room(self):
        most = actions.INSIDE_MOST if self.settings["provider"] == "inside" else actions.SHOWN_MOST
        return most - sum(f["chars"] for f in self.showing)

    def giving(self):
        """Who is given what the user shows, as the page says it."""
        return "the model inside OSSys, which sends it nowhere" if self.settings["provider"] == "inside" else a.Provider(None, self.settings).who

    def typed(self, text, pasted):
        """The files whose paths the user typed in their message: (those read, a note of each that was not)."""
        files, notes, room = [], [], self.room()
        paths, named = actions.given(text, pasted)
        if named:
            notes.append("A file is named in this message, and was not read: Angus reads a path only where you typed the message yourself, as pasted text may name a file you did not mean. "
                         + self.HOW)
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

    def send(self, text, pasted=True):
        if self.work or not text.strip():
            return self.showing and not self.work and self.box("Write what Angus is to do with what you show it, then press Send.")
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        if other := [f for f in self.showing if f.get("to", self.giving()) != self.giving()]:
            # (What was agreed to was that one is given it, and no other.)
            self.showing = [f for f in self.showing if f not in other]
            self.render()
            return self.box(f"You let {other[0]['to']} be given the text of a window, and another model answers now, so it was taken out. Show the window again if this one may have it.")
        if self.ready(lambda: self.send(text, pasted)):
            files, notes = self.typed(text.strip(), pasted)
            files = [*({k: v for k, v in f.items() if k != "to"} for f in self.showing), *files]
            who = a.Provider(None, self.settings).who if self.settings["provider"] != "inside" else a.Inside.who
            try:
                for f in files:
                    self.record.write("shown", a.one_line(f["path"], 1000) or ("what the command angus was given" if f.get("piped") else f"a window of {f['program']}"), f"{f['size']:,} bytes, {f['chars']:,} characters given to {who}")
                self.talk.add("user", text.strip(), **{k: v for k, v in (("files", files), ("notes", notes)) if v})
            except OSError as e:
                return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
            self.showing, self.unread = [], ""
            self.emptied()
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
        self.follow()

    def choices(self):
        """What the user chose in Configure that Angus may do, by name, as it is now: the ticks, and when each kind of action asks. (Called by a Work's thread.)"""
        return {**{c["name"]: c["on"] for c in self.asker.choices()}, **{r["name"]: r["asking"] for r in self.asker.rules()}}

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
            else:
                self.status()

    def finish(self, work, result):
        """An answer's end: kept, counted, shown."""
        if result["used"]:
            self.used.add(result["used"])
        if work.over:
            return self.status()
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
                    self.arranged(m, work.actions)
            except OSError as e:
                self.box(f"The answer could not be kept: {e.strerror or e}.")
        if result["end"] == "failed" and result["text"].strip():
            self.box(str(result["why"]))
        self.render()

    # -- What the window and the command each do in their own way --

    def box(self, message, button=None, done=None, field=None):
        """Something is said to the user or, with a `button`, asked: `done` is called if they press it."""
        raise NotImplementedError

    def configure(self):
        """Opens Angus's section of Configure."""

    def mine(self):
        """The number of the window Angus is used in, or None if there is none or the user is writing in it. (Called by a Work's thread.)"""
        return None

    def away(self):
        """Whether the user is not looking at Angus: "hidden" (OSSys is not in view), "elsewhere" (in another window, Angus's closed among them), or "". (Called by a Work's thread too.)"""
        try:
            if not self.desk.room()["seen"]:
                return "hidden"
            at = self.place()
            return "" if at is not None and any(w["id"] == at and w["focused"] for w in self.desk.windows()) else "elsewhere"
        except (LookupError, ossys.Error, ossys.CallError):
            return ""

    def place(self):
        """The number of the window Angus is used in, whether or not the user writes in it; None: there is none."""
        return None

    @staticmethod
    def notify(summary, body):
        try:
            wimp.notify(summary, body)
        except (ossys.Error, ossys.CallError):
            pass

    def wake(self):
        """Called by a Work's thread: something has come."""

    def render(self):
        """What is shown has changed."""

    def follow(self):
        """A question was sent: its end is to be seen."""
        self.render()

    def status(self):
        """Only what Angus is doing has changed."""

    def emptied(self):
        """What was written was sent."""

    def ended(self, work, result, steps):
        """An answer has ended, and is about to be kept."""

    def arranged(self, m, done):
        """The answer kept as `m` moved windows, which `done` (its Actions) can put back."""
