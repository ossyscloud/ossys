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
import within
import ossys
from ossys import localmodel, wimp

ENDS = {"length": "The answer stopped here, at the most it may have. Ask Angus to go on.",
        "refused": "The model declined to answer this.", "stopped": "Stopped.",
        "actions": "Angus stopped here, as it was not to go on. Ask it to go on if there is more to do.",
        "refusals": "You said no twice, so Angus stopped here. Tell it what you want instead.",
        "said-no": "You said no, so Angus stopped here. Tell it what you want instead.",
        "repeated": "OSSys stopped the model here: it asked for the same thing a second time. Ask in other words, or more exactly.",
        "five": f"OSSys stopped the model here, after {within.MOST} actions: a model inside OSSys may do no more in one answer. Ask it to go on if there is more to do.",
        "budget": "Angus stopped here: today's limit of tokens is reached."}
TOLD_EVERY = 60     # seconds between two notices that a question waits, while OSSys is in view


def say_whether(provider):
    """Whether a model is chosen, for the menus of other programs, which have Ask Angus about this only then (ossys_angus_answers). An option, which any program
    may set: it decides nothing here."""
    on = "" if provider == "none" else "on"
    if (wimp.get_option("angus.model") or "") != on:
        wimp.set_option("angus.model", on)


class Work(threading.Thread):
    """A question being answered: the thread that asks, and what has come. `over`: the window has done with it."""

    def __init__(self, app, talk, model, fetch, budget=None, code=False, again=False):
        super().__init__(daemon=True)
        self.program = False     # (the question is about programming)
        self.code, self.again = code, again     # (by the model for programming; the last question once more)
        self.app, self.talk, self.model, self.fetch, self.budget = app, talk, model, fetch, budget
        self.text, self.halt, self.over, self.note, self.fresh, self.begun, self.asked = "", threading.Event(), False, "", False, time.monotonic(), 0
        self.waiting = False      # (the page asks the user something)
        kind = actions.Actions if isinstance(model, a.Provider) else within.Few if model.acts() else None
        self.actions = kind and kind(app.desk, app.record, app.mine, app.choices, self.halt.is_set, app.giving(), kept=app.kept,
                                       session=app.session, private=actions.holds(talk.messages), seen={f["path"]: f["cut"] for m in talk.messages for f in m.get("files") or () if f["path"]},
                                       changed=self.moved, waiting=self.waits, model=model, left=lambda: budget)
        if kind is within.Few:
            self.actions.heard(talk.messages)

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
        self.waiting = True
        self.tell()
        away = self.app.away()
        if away and (away == "hidden" or time.monotonic() - self.asked > TOLD_EVERY or not self.asked):
            self.asked = time.monotonic()
            self.app.notify("Angus waits for your answer", "OSSys asks whether it may do something.")

    def tell(self, note=None):
        if note is not None:
            self.note, self.waiting = note, False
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
                self.model.note = ""
            self.model.tell = self.tell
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
        if doing := getattr(self.actions, "now", ""):
            return doing
        steps = self.plan()
        now = next((i for i, s in enumerate(steps, 1) if s["state"] == "now"), None)
        return f"Step {now} of {len(steps)}: {steps[now - 1]['text']}" if now else ""

    def answer(self):
        result = a.converse(self.model, a.standing(self.talk.messages, self.again), self.say, self.halt, self.actions, self.budget)
        if result["context"] and not self.halt.is_set():
            result["context"] = [result["context"], self.model.size()]
        return result


THINK = "angus.think"     # (the option: how the tick was left)


class Talker:
    """A conversation, and what it takes to go on with it."""

    HOW = "To show it the file, drop it on this window or press Show a file..."     # (said where a file was named in a message that was pasted)

    def __init__(self):
        self.asker = ossys.lookup("ossys:model/asker@0.6")
        self.history, self.used = a.History(), a.Used()
        self.work = self.inside = self.reading = self.looking = None
        self.found = queue.SimpleQueue()
        self.talk, self.why, self.done, self.last = self.history.new(), {}, queue.SimpleQueue(), 0
        self.desk, self.record = actions.Desk(), record.Record(self.asker)
        self.showing, self.unread, self.agreed = [], "", set()
        self.given = []     # (what programs gave to the Ask bar: apart from `showing`, so that only a question asked there takes it along)
        self.backs = []     # (the messages with which something went that its program would have back: the message, the hand-over's number, the program. Only while Angus runs)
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
        if p == "helper":
            return f"The model runs in OSSys Helper on this computer ({self.model_now() or 'none chosen'}): what you write and show does not leave it."
        who = a.Provider(None, self.settings).who
        return f"What you write and show is sent to {who} ({self.model_now() or 'no model chosen'})."

    def model_now(self):
        """The model that answers now, or that the conversation stays with for its next question: the one set, or the one for programming."""
        if self.work and isinstance(self.work.model, a.Provider):
            return self.work.model.model
        last = next((m for m in reversed(self.talk.messages) if m["role"] == "assistant"), {})
        return last.get("code") is True and self.code_model() or self.settings["model"]

    def let_go(self):
        if self.inside is not None:
            self.inside.close()
            self.inside = None

    def to_whom(self):
        return "" if self.settings["provider"] in ("none", "inside") else f" to {a.Provider(None, self.settings).who}"

    def room(self):
        most = {"inside": actions.INSIDE_MOST, "helper": actions.HELPER_MOST}.get(self.settings["provider"], actions.SHOWN_MOST)
        return most - sum(map(actions.weight, self.showing))

    def giving(self):
        """Who is given what the user shows, as the page says it."""
        return "the model inside OSSys, which sends it nowhere" if self.settings["provider"] == "inside" else a.Provider(None, self.settings).who

    def left(self):
        """The tokens left of today's limit; None: there is none."""
        limit = self.limit()
        return max(0, limit - self.used.today()) if limit else None

    def limit(self):
        """The most tokens a day; 0: no limit, as with a model on this computer, which costs nothing."""
        return 0 if self.settings["provider"] in ("inside", "helper") else self.settings["daily_limit"]

    def answers(self):
        """The model chosen, to ask what it takes."""
        return {"none": a.Off, "inside": a.Inside}.get(self.settings["provider"]) or a.Provider(self.asker, self.settings)

    def gather(self, paths, done):
        """Reads the files the user showed, then calls done(those read, [(path, why)] of the others). A PDF, a picture or an office document takes a while, and
        the page asks about pictures, so where there is one it is done by a thread, and `done` called by `gathered`: `reading` is set until then."""
        to, room, taken, left = self.giving(), self.room(), {f["path"] for f in [*self.showing, *self.given]}, self.left()
        model = self.answers()
        stop, talk, count = threading.Event(), self.talk, len(self.showing) + len(self.given)

        def read():
            files, others = [], []
            for path in paths:
                if path in taken:
                    continue
                try:
                    if count + len(files) >= actions.FILES_MOST:
                        raise actions.Refused(f"At most {actions.FILES_MOST} files go with one message.")
                    f = actions.show_file(path, room - sum(map(actions.weight, files)), model, lambda: left, stop.is_set)
                    if f.get("pictures"):
                        self.agree(f, model, to, stop)
                        f["to"] = to
                    files.append(f)
                except actions.Refused as e:
                    others.append((path, str(e)))
                except Exception as e:  # (a fault of ours is said, not lost with the thread)
                    others.append((path, f"Something went wrong in Angus ({type(e).__name__})."))
            return files, others
        if not any(map(actions.takes_long, paths)):
            return done(*read())
        self.reading = stop
        self.reads()

        def work():
            self.found.put((stop, talk, done, read()))
            self.wake()
        threading.Thread(target=work, daemon=True).start()

    def agree(self, f, model, to, stop):
        """The page draws the pictures that would be sent, and asks. Raises Refused unless the user says yes. (Called by the thread that reads.)"""
        try:
            self.looking = actions.picture_page({"path": f["path"], "size": actions.seen_as(f, model), "to": to}, "", f["pictures"])
            if stop.is_set():
                self.looking.withdraw()
            said = self.looking.answer()["yes"] is True and not stop.is_set()
        except (LookupError, ossys.Error, ossys.CallError) as e:
            raise actions.Refused(f"A picture is sent only once OSSys has shown it to you, and it could not ({getattr(e, 'code', None) or type(e).__name__}).") from None
        finally:
            self.looking = None
        if not said:
            raise actions.Refused("You said no.")

    def gathered(self):
        """What the threads that read have found, given to whoever waits for it. (Called by the loop.)"""
        while not self.found.empty():
            stop, talk, done, (files, others) = self.found.get()
            if self.reading is stop:
                self.reading = None
                self.reads()
                if talk is self.talk:
                    done(files, others)

    def give_up(self):
        """What is being read is not wanted any more."""
        if self.reading:
            self.reading.set()
            self.reading = None
            try:
                if (asked := self.looking) is not None:
                    asked.withdraw()
            except (ossys.Error, ossys.CallError):
                pass
            self.reads()

    def typed(self, text, pasted):
        """The files whose paths the user typed in their message: (the paths, what is said of any that are not read)."""
        notes = []
        paths, named = actions.given(text, pasted)
        if named:
            notes.append("A file is named in this message, and was not read: Angus reads a path only where you typed the message yourself, as pasted text may name a file you did not mean. "
                         + self.HOW)
        return paths, notes

    def send(self, text, pasted=True):
        if self.work or self.reading or not text.strip():
            return self.showing and not self.work and not self.reading and self.box("Write what Angus is to do with what you show it, then press Send.")
        self.look()
        if self.settings["provider"] == "none":
            return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
        if other := [f for f in self.showing if f.get("to", self.giving()) != self.giving()]:
            # (What was agreed to was that one is given it, and no other.)
            self.showing = [f for f in self.showing if f not in other]
            self.render()
            return self.box(f"You let {other[0]['to']} be given {'a picture' if other[0].get('pictures') else 'what a program gave' if other[0].get('handed') else 'the text of a window'}, and another model answers now, so it was taken out. Show it again if this one may have it.")
        if self.ready(lambda: self.send(text, pasted)):
            paths, notes = self.typed(text.strip(), pasted)
            # (A path of the system's may be only spoken of: nothing is said of one that is not read.)
            self.gather(paths, lambda files, others: self.put(text, files, [*notes, *(f"Not read: {a.one_line(path, 200)}. {why}" for path, why in others if path.startswith("/home/"))]))

    def put(self, text, files, notes):
        """The message is put in the conversation, with what goes with it, and asked."""
        if not self.work:
            backs = [f["back"] for f in [*self.showing, *files] if f.get("back")]
            files = [{k: v for k, v in f.items() if k not in ("to", "by", "back")} for f in [*self.showing, *files]]
            who = a.Provider(None, self.settings).who if self.settings["provider"] != "inside" else a.Inside.who
            try:
                for f in files:
                    self.record.write("shown", a.one_line(f["path"], 1000) or ("what the command angus was given" if f.get("piped") else a.one_line(a.named(f), 1000) if f.get("handed") else f"a window of {f['program']}"), f"{f['size']:,} bytes, {f['chars']:,} characters{actions.many(f.get('pictures'))} given to {who}")
                m = self.talk.add("user", text.strip(), **{k: v for k, v in (("files", files), ("notes", notes)) if v})
            except OSError as e:
                return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
            if backs:
                self.backs.append((m, *backs[-1]))
            self.showing, self.unread = [], ""
            self.emptied()
            self.ask(ready=True)

    def ready(self, go):
        """True if a question may be asked now; else the user is told, or asked, and `go` is done if they agree."""
        limit = self.limit()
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

    levels = {}      # how long the model is to think, as the user chose in a conversation, by its name
    fetch = None     # the model inside OSSys the user has said may be downloaded, until it is

    def within(self):
        """The model inside OSSys, the one chosen now: another held in memory is ended. (Not while it answers.)"""
        path = localmodel.chosen().path
        if self.inside and self.inside.path != path:
            self.inside.close()
            self.inside = None
        self.inside = self.inside or a.Inside(path)
        self.inside.instructions = within.INSTRUCTIONS if self.may_act() else ""
        return self.inside

    ACTS = True      # whether a model inside OSSys may be offered its actions here at all

    def may_act(self):
        """Whether the model inside OSSys is offered its five actions: only one that did well enough, and only while Configure says so."""
        try:
            return self.ACTS and localmodel.chosen().acts and self.choices().get("inside-acts") is True
        except (LookupError, ossys.Error, ossys.CallError):
            return False

    def lacking(self):
        """The model to download first, None if it is here. (The answer to the question is used up.)"""
        fetch, self.fetch = self.fetch, None
        return fetch if fetch and not fetch.here() else None

    def others(self):
        """The models the last question may be asked again with: [(name, title, whether it is to think first, or for how long)]. Only the same provider's, so that the conversation goes nowhere new: of OSSys
        Helper's all it has, of another's the one set and the one for programming."""
        p, said = self.settings["provider"], self.talk.messages
        if p in ("none", "inside") or not said:
            return []
        pictures, title = any(f.get("pictures") for m in said for f in m.get("files") or ()), {h[0]: h[1] for h in a.Provider.HERE}
        if p == "helper" and a.Provider.HERE:
            some = [h[0] for h in a.Provider.HERE if h[2] or not pictures]
        else:
            some = [] if pictures else [n for n in (self.settings["model"], self.code_model()) if n]
        last, can = said[-1].get("model"), {h[0] for h in a.Provider.HERE if h[3]} if p == "helper" else set()
        levels = {n: o["values"] for n in some if (o := a.levels(n))} if p == "helper" else {}
        return [(n, title.get(n, n), False) for n in dict.fromkeys(some) if n not in levels and (a.one_line(n, 80) != last or said[-1].get("think"))] + \
               [(n, f"{title.get(n, n)}, thinking {t.lower()}", v) for n, values in levels.items() for v, t in values if a.one_line(n, 80) != last or said[-1].get("level") != v] + \
               [(n, f"{title.get(n, n)}, thinking first", True) for n in dict.fromkeys(some) if n in can and n not in levels and not (a.one_line(n, 80) == last and said[-1].get("think"))]

    def level(self, model=None):
        """How long the model that answers next (or `model`) is to think, where it can be told: (the values, each with its words; the one in force). What the user chose beside the field for
        this conversation, else as its last answer was made, else as Configure has it. None: it cannot be told (or what may be set is not known yet)."""
        model = model or self.model_now()
        o = a.levels(model) if self.settings["provider"] == "helper" else None
        if not o:
            return None
        # (One asked again was made so for that once.)
        last = next((m["level"] for m in reversed(self.talk.messages) if m.get("level") and not m.get("again")), "")
        may = dict(o["values"])
        return o["values"], next((v for v in (self.levels.get(self.talk.name), last, a.chosen().get(model, {}).get("thinking")) if v in may), o["value"])

    def think_first(self):
        """Whether the user has ticked that the model is to think before it answers."""
        return wimp.get_option(THINK) == "on"

    def code_model(self):
        """The model of the same provider set for programming; "": the one set does it all."""
        try:
            return "" if self.settings["provider"] in ("none", "inside") else self.asker.code_model()
        except (ossys.Error, ossys.CallError):
            return ""

    def ask_again(self, name, think=False):
        """The last question once more, by another model or the same without thinking first, or after it was stopped before there was an answer. Its answer stands in the conversation in place of the one before, which is still shown."""
        self.look()
        if (name, think) in [(n, t) for n, _, t in self.others()]:
            self.ask(again=name, think=think)

    def may_think(self):
        """Whether the model that answers next thinks or does not, as it is asked, and so has the tick: one of OSSys Helper's, until the app has said that it cannot. (Never one that is told
        for how long: that has the choice, `level`, and not both.)"""
        if self.settings["provider"] != "helper":
            return False
        model = self.model_now()
        return not a.levels(model) and (not a.Provider.HERE or any(h[3] for h in a.Provider.HERE if h[0] == model))

    def ask(self, ready=False, again="", think=None):
        """Asks for an answer to the conversation's last message; `again`: by this model, though there is one. `think`: whether it is to think first (None: as the user has it)."""
        if self.work or not self.talk.messages or (self.talk.messages[-1]["role"] != "user" and not again):
            return
        if not ready:
            self.look()
            if self.settings["provider"] == "none":
                return self.box("Angus is off: choose the model that answers in Configure.", "Open Configure", self.configure)
            if not self.ready(lambda: self.ask(again=again, think=think)):
                return
        code = program = False
        if self.settings["provider"] == "inside":
            model = self.within()
        else:
            # (Not where pictures were shown: it was the model set that was found to take them.)
            name, program = self.code_model(), a.about_code(self.talk.messages)
            code = bool(name) and (again == name or not again and not any(f.get("pictures") for m in self.talk.messages for f in m.get("files") or ()) and program)
            name = again or (name if code else "")
            model = a.Provider(self.asker, {**self.settings, "model": name} if name else self.settings)
            # (About programming it thinks first whatever the tick says: there it is worth the wait.)
            model.think = program or self.think_first() if think is None else think is True
            if level := think if isinstance(think, str) else (self.level(model.model) or ((), ""))[1]:
                model.set = {**model.set, "thinking": level}
        self.why.pop(self.talk.name, None)
        limit = self.limit()
        try:
            self.talk.asking(model.who)
        except OSError as e:
            return self.box(f"The conversation could not be kept, so nothing was sent: {e.strerror or e}.")
        self.work = Work(self, self.talk, model, self.lacking(), max(0, limit - self.used.today()) if limit else None, code, bool(again) and self.talk.messages[-1]["role"] == "assistant")
        self.work.program, self.work.note = program, "Asking..."
        self.work.start()
        self.follow()

    def choices(self):
        """What the user chose in Configure that Angus may do, by name, as it is now: the ticks, and when each kind of action asks. (Called by a Work's thread.)"""
        return {**{c["name"]: c["on"] for c in self.asker.choices()}, **{r["name"]: r["asking"] for r in self.asker.rules()}}

    def stop(self):
        self.give_up()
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
                self.finish(work, {"text": work.text, "end": "stopped", "left_out": 0, "used": 0, "why": None, "cost": dict(getattr(work.model, "took", {}))})
            else:
                self.status()

    def finish(self, work, result):
        """An answer's end: kept, counted, shown."""
        if result["used"] and not getattr(work.model, "free", False):
            self.used.add(result["used"])
        if work.over:
            return self.status()
        work.over, self.work, self.last = True, None, time.monotonic()
        if result["end"] == "failed":
            self.why[work.talk.name] = result["why"]
        did, steps = work.did(), work.actions.plan.ended(result["end"]) if work.actions else []
        if said := within.nothing(result, work):
            result["nothing"] = said
        self.ended(work, result, steps)
        cost = result.get("cost")
        if cost is not None:
            cost["took"] = round(max(0, time.monotonic() - work.begun - getattr(work.actions, "waited", 0)), 1)
        if result["text"].strip() or did or steps or result["end"] == "refused":
            more = {k: v for k, v in (("left_out", result["left_out"]), ("end", result["end"] if result["end"] in ENDS else ""), ("did", did), ("plan", steps), ("unable", result.get("unable")), ("note", result.get("note")), ("nothing", result.get("nothing")), ("context", result.get("context")), ("cost", cost), ("code", work.code), ("program", work.program), ("again", work.again), ("think", getattr(work.model, "think", False) and work.model.thinks()), ("level", work.model.settled().get("thinking") if isinstance(work.model, a.Provider) else "")) if v}
            try:
                m = work.talk.add("assistant", result["text"], model=a.one_line(work.model.model or work.model.who, 80), **more)
                if work.actions and work.actions.before:
                    self.arranged(m, work.actions)
            except OSError as e:
                self.box(f"The answer could not be kept: {e.strerror or e}.")
        if result["end"] == "failed" and (result["text"].strip() or work.again):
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

    def reads(self):
        """Files begin or end being read (`reading`)."""
        self.status()

    def emptied(self):
        """What was written was sent."""

    def ended(self, work, result, steps):
        """An answer has ended, and is about to be kept."""

    def arranged(self, m, done):
        """The answer kept as `m` moved windows, which `done` (its Actions) can put back."""
