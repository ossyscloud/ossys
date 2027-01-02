"""The Angus section's pane: which language model answers in !Angus, its key, and the day's limit (ADR 0170).

Nothing here is an option: options may be set by any program. The Net module keeps all of it, behind an interface granted to
Configure alone (ossys:model/keeper): the key goes in and never comes back, so the pane can only say that there is one.
What Angus may do is kept there too (`choices` and `rules`, ADR 0171, 0179), for the same reason: whether windows' titles are sent, and
when each kind of action asks. Those are the pane's second page (`rights`), with a button for the record of what it did, which is kept there too (ADR 0175).
"""

import json
import subprocess
import sys
import textwrap
import threading

import ossys
from ossys import localmodel, wimp

import helper
from wrapped import wrapped

sys.path.insert(1, "/apps/Utilities/!Angus")
import anguslib  # noqa: E402
import record  # noqa: E402

TITLES, CONFINE, INSIDE = "window-titles", "confine-commands", "inside-acts"
# What it may do: each kind of action, and what a yes covers under "Ask once", or what "Don't ask" risks. As shipped: SHIPPED (net-model.ts, ADR 0179).
ASKING = [("never", "Don't ask"), ("once", "Ask once"), ("always", "Ask every time")]
RIGHTS = [
    "Windows",
    ("ask-look", "Look at the list of your windows", "Titles are sent to the company whose model answers, unless you turn them off below."),
    ("ask-arrange", "Arrange your windows", "You can undo it."),
    ("ask-close", "Close a window", "Work not saved in it may be lost. A yes is for that program's windows."),
    "Files",
    ("ask-read", "Read files and folders you did not show it", "A yes is for that folder and those in it, never for keys. With Don't ask, a text that misleads the model could have any other file of yours sent to the company."),
    ("ask-write", "Make or change a file: text, or a program's source", "A yes is for that one file, and a program is asked about each time. With Don't ask, files, programs among them, may change without your knowing until you look. The old one is kept for 30 days."),
    "The web",
    ("ask-pages", "Read a web page", "A yes is for 20 pages of that site. With Don't ask, a text that misleads the model could have what it has read sent to any site, inside an address."),
    ("ask-open-addresses", "Open a web address in your browser", "It opens with your sign-ins, and an address can carry your words. A yes is for 20 pages of that site."),
    "Opening things",
    ("ask-open-reviewed", "Open OSSys's simple applications (Edit, Clock, Paint...)", "They only open."),
    ("ask-open-others", "Open any other application, or a program of yours", "A yes is for that one. With Don't ask, programs in your files may run without your knowing, and can do anything you can."),
    ("ask-open-documents", "Open plain documents (text, pictures, sound, PDF)", "They only open."),
    ("ask-open-files", "Open any other file, or show a folder", "A yes is for that one. With Don't ask, a file that acts when it is opened may do so without your knowing."),
    "Commands",
    ("ask-commands", "Run a command that can only read", "A yes is for that very command. What it prints is sent to the company. One that reads a folder also goes by your choice for reading files."),
    ("ask-try", "Build and run a program it wrote to test it, and correct it", "It runs confined, on copies, with no network. With Don't ask, Angus builds, runs and corrects it by itself, and asks after five failures. "
     "What the program prints is sent to the company."),
    (CONFINE, "Confine commands: one folder that you see in the question, no network, nothing else of yours", "If you turn this off, a command can do all that you can: read your keys and "
     "passwords, change or delete any file, use the network. Each is then asked about."),
    "Settings",
    ("ask-settings", "Change a setting (theme, zoom, backdrop, tabs, workspaces, sound)", "A yes is for that one setting. You can put it back."),
]
# What a model inside OSSys may do of it (within.py of Angus, ADR 0194), and what it risks there, where nothing is sent.
INSIDE_RIGHTS = [
    ("ask-read", "Read files and folders you did not show it", "A yes is for that folder and those in it, never for keys."),
    ("ask-look", "Look at the list of your windows", "Their titles too, unless you turn them off below."),
    ("ask-open-reviewed", "Open OSSys's simple applications (Edit, Clock, Paint...)", "They only open."),
    ("ask-open-others", "Open any other application", "A yes is for that one."),
    ("ask-open-documents", "Open plain documents (text, pictures, sound, PDF)", "They only open."),
    ("ask-open-files", "Open any other file", "A yes is for that one. With Don't ask, a file that acts when it is opened may do so without your knowing."),
]
SHIPPED = {TITLES: True, CONFINE: True, "ask-look": "never", "ask-arrange": "never", "ask-close": "always", "ask-read": "once", "ask-write": "always", "ask-pages": "once",
           "ask-open-addresses": "always", "ask-open-reviewed": "never", "ask-open-others": "once", "ask-open-documents": "never", "ask-open-files": "once", "ask-commands": "once", "ask-try": "always",
           "ask-settings": "once"}
CLAIM, WAKE, TEST, CLEARED, PAIRED = "angus-configure", "angus:asked", "angus:test", "angus:cleared", "angus:helper"
BY = [("", "Automatic"), ("processor", "The processor"), ("card", "The graphics card")]     # (the model inside OSSys)
PROVIDERS = [("none", "Off"), ("openai", "OpenAI"), ("anthropic", "Anthropic"), ("openrouter", "OpenRouter"),
             ("compatible", "Another compatible address"), ("helper", "OSSys Helper on this computer"), ("inside", "The model inside OSSys")]
WORDS = dict(PROVIDERS)
ONLINE = ("openai", "anthropic", "openrouter", "compatible")     # (those with a key and a limit)
SAME = "The same one"
LIMIT = 200_000     # tokens a day, until another number is given
# (A sentence a line: a form is as wide as its longest.)
WHERE = {
    "none": ["Angus is off. Nothing is sent anywhere."],
    "openai": ["What you write to Angus and show it, with the conversation so far, is sent to OpenAI (api.openai.com).", "It charges your account there."],
    "anthropic": ["What you write to Angus and show it, with the conversation so far, is sent to Anthropic (api.anthropic.com).", "It charges your account there."],
    "openrouter": ["What you write to Angus and show it, with the conversation so far, is sent to OpenRouter (openrouter.ai),", "and by it to the company whose model it is. It charges your account there."],
    "compatible": ["What you write to Angus and show it, with the conversation so far, is sent to the address above.", "The server there must take OpenAI's chat completions.",
                   "One on this computer (Ollama: http://127.0.0.1:11434/v1) needs OSSys Helper (with 'this computer itself' ticked) or ossys-netd running: see Help."],
    "helper": ["What you write to Angus and show it stays on this computer: OSSys Helper, the app, runs the model here.", "Get a model in the app's window first, under Models. The command ask uses the same one, with the same settings."],
    "inside": ["What you write to Angus and show it goes nowhere: the model runs inside OSSys.", "It is small, so expect simple answers."],
}


FLAG = "chrome://flags/#force-high-performance-gpu"  # (no page can open it: it is copied)


def local(m):
    return f"{m.title} ({m.gb})"


def lines(name, texts):
    return [{"kind": "label", "name": f"{name}-{n}", "label": t} for n, t in enumerate(texts)]


class Form:
    """The pane, as Configure's other forms are: `controls`, `attach`, `refresh`, `handle`, `close`."""

    def __init__(self):
        self.pane, self.said, self.found, self.busy, self.rights, self.record = None, "", [], False, False, None
        self.keeper = ossys.lookup("ossys:model/keeper@0.6")
        self.options = {}     # (what the pane shows of the settings of OSSys Helper's models, by model and name, until Save)
        helper.watch("angus", lambda: wimp.offer_file(PAIRED, CLAIM))
        self.claim = wimp.claim_files([CLAIM])
        self.kept()

    def kept(self):
        """What is kept, as what the pane shows."""
        s = self.keeper.status()
        self.has_key = s["has_key"]
        self.now = {"provider": s["provider"], "address": s["address"] if s["provider"] == "compatible" else "", "model": s["model"], "code": self.keeper.code_model(),
                    "limit": str(s["daily_limit"] if s["provider"] != "none" else LIMIT)}
        self.set = dict(self.now)
        on = "" if s["provider"] == "none" else "on"     # (Other programs' menus have "Ask Angus about this" only with a model to answer.)
        if (wimp.get_option("angus.model") or "") != on:
            wimp.set_option("angus.model", on)
        self.kept_choices()

    def kept_choices(self):
        # (One this pane does not know of, or that is not told of, is not shown.)
        self.choices = {**{c["name"]: c["on"] for c in self.keeper.choices() if c["name"] in (TITLES, CONFINE, INSIDE)},
                        **{r["name"]: r["asking"] for r in self.keeper.rules() if r["name"] in SHIPPED}}
        self.inside = self.choices.pop(INSIDE, False)     # (on the first page, and kept at once)
        self.ticks = dict(self.choices)

    def rights_controls(self):
        """The second page: what Angus may do."""
        inside = self.now["provider"] == "inside"
        out = lines("heading", ["When Angus is about to do one of these things, does OSSys ask you first?",
                                "Ask once: your first yes counts until Angus quits or you log out. The question says for what.",
                                "The model inside OSSys can do these and nothing else, five in one answer at most. The choices are the same ones an online model goes by." if inside else
                                "Always asked: a command that may change files or is not confined, and a file that runs by itself (set-up files, applications, git's, the clock's)."])
        if self.said:
            out += lines("said", textwrap.wrap(self.said, 95))
        for row in INSIDE_RIGHTS if inside else RIGHTS:
            if isinstance(row, str):
                out.append({"kind": "heading", "name": "about-" + row.lower().replace(" ", "-"), "label": row})
                continue
            name, what, risk = row
            if name in self.ticks:
                out.append({"kind": "tick", "name": name, "label": what, "value": "on" if self.ticks[name] else "off"} if name == CONFINE else
                           {"kind": "choice", "name": name, "label": what, "value": dict(ASKING).get(self.ticks[name], "Ask every time"), "options": [w for _, w in ASKING]})
                out += lines(name + "-note", [risk])
        out.append({"kind": "heading", "name": "sent", "label": "What it is told" if inside else "What is sent"})
        out.append({"kind": "tick", "name": TITLES, "label": "Angus may see the titles of your windows, when it looks at them for you" if inside else "Angus may send the titles of your windows, when it looks at them for you", "value": "on" if self.ticks.get(TITLES) else "off"})
        out += lines("titles-note", ["A title may hold a document's name or a web page's. What is in a window is never given to a model inside OSSys unless you show it." if inside else "A title may hold a document's name or a web page's. What is in a window is sent only if you point at it and say yes."])
        out += lines("never", ["Whatever you choose: Angus is never given keys or passwords, sends no mail, and cannot change its own files or these choices.", "Each thing it does is a line in the conversation, and in a record that no program can change."])
        return wrapped(out) + [{"kind": "button", "name": "help", "label": "Help"}, {"kind": "button", "name": "record", "label": "Record of actions..."}, {"kind": "button", "name": "shipped", "label": "As shipped"},
                      {"kind": "button", "name": "back", "label": "Back"}, {"kind": "button", "name": "save", "label": "Save"}]

    def save_rights(self):
        """Keeps the second page's choices: those changed, one by one. Then the first page, where what is said can be seen (the second is longer than most screens)."""
        self.read_rights()
        self.rights = False
        try:
            for name, on in self.ticks.items():
                if on != self.choices[name]:
                    (self.keeper.set_choice if name in (TITLES, CONFINE) else self.keeper.set_rule)(name, on)
        except ossys.Error as e:
            self.kept_choices()
            return self.say(str(e.code))
        self.kept_choices()
        self.say("Saved.")

    def read_rights(self):
        for k, v in self.pane.get_values():
            if k in self.ticks:
                self.ticks[k] = v == "on" if k in (TITLES, CONFINE) else next((r for r, w in ASKING if w == v), "always")

    def controls(self):
        if self.rights:
            return self.rights_controls()
        n, provider = self.now, self.now["provider"]
        out = [{"kind": "heading", "name": "heading", "label": "Angus, the assistant"},
               {"kind": "choice", "name": "provider", "label": "The model that answers", "value": WORDS[provider], "options": [w for _, w in PROVIDERS]}]
        if provider == "helper":
            out += self.helper_controls()
        if provider in ONLINE:
            if provider == "compatible":
                out.append({"kind": "field", "name": "address", "label": "Address", "value": n["address"]})
            has = self.has_key and provider == self.set["provider"]
            out += [
                {"kind": "field", "name": "key", "label": "Key (one is kept; type here to replace it)" if has else "Key (if the server wants one)" if provider == "compatible" else "Key", "value": "", "options": ["secret"]},
                {"kind": "field", "name": "model", "label": "Model", "value": n["model"]},
                *([{"kind": "choice", "name": "found", "label": "Models it has", "value": n["model"] if n["model"] in self.found else "", "options": self.found}] if self.found else []),
                {"kind": "field", "name": "code", "label": "Model for programming (empty: the same one)", "value": n["code"]},
                {"kind": "number", "name": "limit", "label": "Tokens a day at most (0: no limit)", "value": n["limit"], "options": ["0", "100000000"]},
                *lines("limit-note", [f"Used today: {anguslib.Used().today():,}. A token is about four letters, and the whole conversation counts with each question.",
                                      "This counts tokens, not money: set a limit on the provider's website as well."]),
            ]
        out += lines("where", WHERE[provider])
        if provider == "inside":
            by, tests = localmodel.option(localmodel.CHOICE), localmodel.results()["tests"]
            power = localmodel.option("system.power")
            # (The one for how the computer is powered now, if there is one: the newest.)
            it = localmodel.chosen()
            # (Of the model chosen alone.)
            tests = [t for t in tests if t["on"].get("model", [""])[0] == it.path]
            tested = next((t for t in reversed(tests) if t["on"]["power"] == (power if power != "unknown" else "")), tests[-1] if tests else None)
            out += [{"kind": "choice", "name": "local", "label": "Which", "value": local(it), "options": [local(m) for m in localmodel.OFFERED]}]
            why = "" if it.here() else localmodel.refusal(it)
            out += lines("local-note", [it.line, f"It is {it.by}, under the licence Apache-2.0: anyone may use it.", f"It needs {it.memory} of free memory while it answers.",
                                        "It is here." if it.here() else f"Angus asks before it downloads it: {it.gb}, once, kept in this browser until you delete it or log out.",
                                        *textwrap.wrap(why and f"It cannot be downloaded: {why}.", 95)])
            if it.acts:
                out += [{"kind": "tick", "name": INSIDE, "label": "When you ask, Angus may look in folders, read files and open things with it", "value": "on" if self.inside else "off"}]
                out += lines("acts-note", ["It never changes, moves or deletes a file, runs a command or reads the web. Untick this to have it only talk:",
                                           "the first answer then comes sooner, as it need not read what it may do."])
            else:
                out += lines("acts-note", ["With this model Angus only talks. Those that can look in folders, read files and open things:", ", ".join(m.title for m in localmodel.OFFERED if m.acts) + "."])
            out += [{"kind": "heading", "name": "speed", "label": "Its speed here"},
                    {"kind": "choice", "name": "by", "label": "Answers by", "value": dict(BY).get(by, "Automatic"), "options": [w for _, w in BY]}]
            out += lines("speed-note", [line for t in localmodel.described(tested, by) for line in textwrap.wrap(anguslib.show(t), 95)])
            # (OSSys cannot choose the card; on Windows the browser may have given the slower of two.)
            if tested and localmodel.may_have_faster(tested["on"]["card"]):
                out += lines("card-note", ["If this computer has a second, faster graphics card, set this to Enabled and start the browser again:", FLAG])
                out += [{"kind": "button", "name": "copy-flag", "label": "Copy the address", "options": ["here"]},
                        {"kind": "button", "name": "card-help", "label": "Help on the card"}]
        if provider in ONLINE:
            out += lines("key-note", ["The key is sealed in this browser, and sent only to that address.", "No program can read it, Angus included. Log out forgets it."])
        if self.said:
            out += lines("said", textwrap.wrap(self.said, 95))
        out.append({"kind": "button", "name": "help", "label": "Help"})
        if provider in ONLINE:
            out += [{"kind": "button", "name": "list", "label": "List models"}, {"kind": "button", "name": "test", "label": "Test"},
                    {"kind": "button", "name": "rights", "label": "What it may do..."}]
        if provider == "inside":
            if localmodel.chosen().acts and self.inside:
                out.append({"kind": "button", "name": "rights", "label": "What it may do..."})
            out.append({"kind": "button", "name": "speed-test", "label": "Test the speed"})
            if any(m.here() for m in localmodel.OFFERED):
                out.append({"kind": "button", "name": "remove", "label": "Delete downloads"})
        if provider == "helper":
            if helper.provides("models"):
                out += [{"kind": "button", "name": "list", "label": "List models"}, {"kind": "button", "name": "test", "label": "Test"}]
            out.append({"kind": "button", "name": "rights", "label": "What it may do..."})
        if self.set["provider"] != "none":
            out.append({"kind": "button", "name": "forget", "label": "Turn off and forget the key" if self.has_key else "Turn off"})
        out.append({"kind": "button", "name": "save", "label": "Save"})
        return out

    def helper_controls(self):
        """OSSys Helper's part: which of its models, and what the app says may be set of each."""
        n, label = self.now, lambda t: [{"kind": "label", "label": w} for w in textwrap.wrap(t, 95)]
        if not helper.provides("models"):
            return [w for t in helper.service("models", "") if t for w in label(t)] + [helper.button("helper-open")]
        some = [m for m in self.found if m] or ([n["model"]] if n["model"] else [])
        if not some:
            return label("Asking for its models..." if self.busy else "Press List models to see those the app has.")
        code = list(dict.fromkeys([SAME, *some, *([n["code"]] if n["code"] else [])]))
        out = [{"kind": "choice", "name": "found", "label": "Model", "value": n["model"] if n["model"] in some else "", "options": some}]
        if len(code) > 2:
            out += [{"kind": "choice", "name": "code", "label": "For programming", "value": n["code"] or SAME, "options": code},
                    *label("Angus asks this one when your question is about code, and says so. The first answer waits while it is loaded.")]
        for model in dict.fromkeys(m for m in (n["model"], n["code"]) if m):
            options = anguslib.Provider.OPTIONS.get(model, [])
            if options:
                out.append({"kind": "heading", "name": f"options-{model}", "label": f"{model} in OSSys Helper"})
            for o in options:
                names = dict(o["values"])
                out.append({"kind": "choice", "name": f"set:{o['name']}:{model}", "label": o["title"], "value": names.get(self.chosen(model, o), ""), "options": list(names.values())})
                out += label(o["about"])
        return out

    def chosen(self, model, option):
        """What a model's setting is: the user's choice, here or kept, or as the app has it."""
        now = self.options.get((model, option["name"])) or anguslib.chosen().get(model, {}).get(option["name"])
        return now if now in dict(option["values"]) else option["value"]

    def attach(self, pane):
        self.pane = pane
        self.list_helpers()

    def refresh(self):
        if self.pane is not None:
            wimp.set_controls(self.pane, self.controls())

    def say(self, words):
        self.said = anguslib.show(words)
        self.refresh()

    def read(self):
        """What the pane holds now, into `now`; the key typed is given back, and kept nowhere here."""
        v = dict(self.pane.get_values())
        for k in ("address", "model", "limit", "code"):
            if k in v:
                self.now[k] = v[k].strip()
        if self.now["code"] == SAME:
            self.now["code"] = ""
        for k in (k for k in v if k.startswith("set:")):
            _, name, model = k.split(":", 2)
            o = next((o for o in anguslib.Provider.OPTIONS.get(model, ()) if o["name"] == name), None)
            if o and (value := next((w for w, t in o["values"] if t == v[k]), None)):
                self.options[model, name] = value
        return v.get("key", "")

    def save(self):
        """Keeps what the pane shows. True if it was taken."""
        key = self.read()
        n = self.now
        try:
            limit = max(0, min(int(n["limit"] or 0), 100_000_000))
        except ValueError:
            self.say("The limit is a number of tokens.")
            return False
        try:
            self.keeper.set(n["provider"], n["address"], n["model"], limit, key.encode("utf-8", "replace"))
            if n["provider"] in (*ONLINE, "helper") and n["code"] != self.keeper.code_model():
                self.keeper.set_code_model(n["code"])
        except ossys.Error as e:
            self.say(str(e.code))
            return False
        for (model, name), value in self.options.items():
            # (As the app has it is kept as no choice, so that it goes on being so.)
            o = next((o for o in anguslib.Provider.OPTIONS.get(model, ()) if o["name"] == name), {})
            anguslib.choose(model, name, "" if value == o.get("value") else value)
        self.options = {}
        self.kept()
        return True

    def ask(self, what):
        """List models and Test: what the pane shows is kept first; then a thread asks, since a server may be slow."""
        if self.busy or not self.save():
            return
        self.begin(what)

    def list_helpers(self):
        """OSSys Helper's models and their settings, as the pane shows it, if that is the provider kept: nothing is kept for it."""
        if self.now["provider"] == self.set["provider"] == "helper" and not self.found and not self.busy and helper.provides("models"):
            self.begin("look")

    def begin(self, what):
        if what == "test" and not self.now["model"]:
            return self.say("Press List models and choose one first." if self.now["provider"] == "helper" else "Give a model's name first, or press List models and choose one.")
        self.busy = True
        if what != "look":
            self.say("Asking...")
        provider = anguslib.Provider(None, self.keeper.status())

        def work():
            try:
                r = (self.keeper.test if what == "test" else self.keeper.models)()
                body = b""
                while len(body) < 8_000_000 and (piece := bytes(r["body"].read(262144))):
                    body += piece
                r["body"].close()
                answer = body if r["status"] == 200 else anguslib.explain(r["status"], body, provider.who, provider.model)
            except (ossys.Error, ossys.CallError) as e:
                answer = anguslib.unasked(getattr(e, "code", "unreachable"), provider.who)
            except Exception as e:
                answer = anguslib.Failure(f"Something went wrong ({type(e).__name__}).")
            self.answer = (what, provider.who, answer)
            wimp.offer_file(WAKE, CLAIM)
        threading.Thread(target=work, daemon=True).start()

    def answered(self):
        what, who, answer = self.answer
        self.busy = False
        self.read_rights() if self.rights else self.read()
        if isinstance(answer, Exception):
            return self.say(str(answer))
        try:
            said = json.loads(answer)
            if what == "test":
                worked = isinstance(said.get("choices") or said.get("content"), list) or said.get("type") == "message"
                return self.say(f"It works: {who} answered." if worked else f"{who} answered, but not as a language model does. Check the address.")
            names = sorted({anguslib.one_line(m["id"], 200) for m in said["data"] if isinstance(m.get("id"), str)})
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.say(f"{who} answered, but not as a language model's server does. Check the address.")
        if self.set["provider"] == "helper":
            self.found = names
            anguslib.Provider.OPTIONS = {m["id"]: anguslib.settings_of(m.get("options")) for m in said["data"] if isinstance(m.get("id"), str)}
            if what == "look":
                # (Nobody pressed anything: the models and their settings are there to choose from.)
                return self.say(self.said)
            if names and self.now["model"] not in names:
                self.now["model"] = names[0]
            return self.say(f"OSSys Helper has {len(names)} model{'' if len(names) == 1 else 's'} here. Choose one, then Save." if names else "OSSys Helper has no model yet: get one in its window, under Models.")
        # (Hundreds, at some: what is typed in Model narrows them.)
        part = self.now["model"].lower()
        some = [m for m in names if part in m.lower()]
        self.found = some if part and some and some != [self.now["model"]] else names
        self.say(f"{who} has {len(names)} model{'' if len(names) == 1 else 's'}" + (f", {len(self.found)} of them with '{self.now['model']}' in the name" if len(self.found) < len(names) else "")
                 + ". Choose one under 'Models it has', then Save." if names else f"{who} lists no models: type the name of one.")

    def handle(self, event):
        kind, target, text = event["kind"], event["target"], event["text"]
        if kind == "file-offered" and text == TEST:
            # (Angus has tested the speed.)
            if self.now["provider"] == "inside" and not self.rights:
                self.said = ""
                self.refresh()
            return True
        if kind == "file-offered" and text == WAKE:
            self.answered()
            return True
        if kind == "file-offered" and text == PAIRED:
            if not self.rights:
                self.read()
                self.list_helpers()
                self.refresh()
            return True
        if kind == "file-offered" and text == CLEARED:
            if self.record:
                self.record.render()
            return True
        if self.record and target == self.record.id:
            if kind == "document-link":
                self.record.link(text)
            elif kind in ("close-request", "window-closed"):
                self.record.close()
                self.record = None
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-changed" and text == "provider":
            self.read()
            chosen = dict(self.pane.get_values()).get("provider", "")
            provider = next((p for p, w in PROVIDERS if w == chosen), "none")
            same = provider == self.set["provider"]
            self.now.update(provider=provider, model=self.set["model"] if same else "", code=self.set["code"] if same else "", address=self.set["address"] if same else "")
            self.found, self.said, self.options = [], "", {}
            self.list_helpers()
            self.refresh()
        elif kind == "form-changed" and text == "by":
            chosen = dict(self.pane.get_values()).get("by", "")
            wimp.set_option(localmodel.CHOICE, next((v for v, w in BY if w == chosen), ""))
            self.say("")
        elif kind == "form-changed" and text == "local":
            # (Kept at once, as `by` is: Angus reads it at the next question.)
            now = dict(self.pane.get_values()).get("local", "")
            wimp.set_option(localmodel.CHOSEN, next((m.choice for m in localmodel.OFFERED if local(m) == now), ""))
            self.say("")
        elif kind == "form-changed" and text == INSIDE:
            try:
                self.keeper.set_choice(INSIDE, dict(self.pane.get_values()).get(INSIDE) == "on")
            except ossys.Error as e:
                return self.say(str(e.code)) or True
            self.kept_choices()
            self.say("")
        elif kind == "form-button" and text == "helper-open":
            helper.open_section()
        elif kind == "form-changed" and text == "code" and self.now["provider"] == "helper":
            # (Its settings are shown with it.)
            self.read()
            self.refresh()
        elif kind == "form-button" and text == "remove":
            try:
                n = localmodel.remove()
                self.say("What was downloaded is deleted." if n else "There is nothing to delete.")
            except OSError as e:
                self.say(f"It could not be deleted: {e.strerror or e}.")
        elif kind == "form-button" and text == "copy-flag":
            wimp.set_clipboard(FLAG)
            self.say("The address is copied: paste it into the browser's address bar.")
        elif kind == "form-button" and text == "card-help":
            helppage.open_page("Ask.html")
        elif kind == "form-button" and text == "speed-test":
            # (By Angus itself, whose window says how it goes and has Stop.)
            if self.save():
                if not wimp.offer_file(TEST, "angus-app"):
                    subprocess.Popen(["/bin/python", "/apps/Utilities/!Angus/!RunImage.py", "--test"], cwd="/home", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
                self.say("Angus's window shows how the test goes.")
        elif kind == "form-changed" and text == "found":
            self.read()
            self.now["model"] = dict(self.pane.get_values()).get("found", "")
            if self.now["provider"] == "helper":
                self.refresh()
                return True
            self.pane.update_controls([{"kind": "field", "name": "model", "label": "Model", "value": self.now["model"], "options": []}])
        elif kind == "form-button" and text == "rights":
            self.read()
            self.rights = True
            self.say("")
        elif kind == "form-button" and text == "back":
            self.rights = False
            self.kept_choices()
            self.say("")
        elif kind == "form-button" and text == "record":
            if self.record is None:
                self.record = record.View(self.keeper, lambda: wimp.offer_file(CLEARED, CLAIM))
            else:
                self.record.front()
            self.record.render()
        elif kind == "form-button" and text == "shipped":
            self.ticks.update({k: v for k, v in SHIPPED.items() if k in self.ticks})
            self.say("These are as shipped. Press Save to keep them.")
        elif kind == "form-button" and text == "save" and self.rights:
            self.save_rights()
        elif kind == "form-button" and text == "save":
            if self.save():
                self.say("Saved." if self.set["provider"] != "none" else "Angus is off.")
        elif kind == "form-button" and text in ("list", "test"):
            self.ask(text)
        elif kind == "form-button" and text == "forget":
            self.keeper.forget()
            self.kept()
            self.found = []
            self.say("Angus is off, and nothing of the key is kept.")
        elif kind == "form-button" and text == "help":
            import helppage
            helppage.open_page("Angus.html")
        return True

    def close(self):
        helper.unwatch("angus")
        try:
            self.claim.close()
        except Exception:
            pass
        if self.record:
            self.record.close()
        self.pane = self.record = None
