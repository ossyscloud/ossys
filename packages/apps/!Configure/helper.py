"""Configure ▸ OSSys Helper: pairing this browser with the app on the user's computer, and what the app provides (ADR 0199, 0211).

One pairing is for all of it. Which services there are is the user's choice in the app; this pane asks the app as it opens and at
Refresh, and shows them, and the sections where each is used (network.py, angus.py, usage.py) offer what is there. Pair asks the app;
the number the app shows is shown here too, and the user says yes in the app's window, not here. The Net module does the asking, and
keeps the token the app gives sealed in this browser: this program never has it. Only this program may ask it to (its interface is
granted to Configure alone), and only at the button. The asking waits in a thread, which offers WAKE when there is something to show.
"""

import textwrap
import threading

import ossys
from ossys import wimp

import helppage

INTERFACE = "ossys:helper/pairing@0.4"
TITLE, CLAIM, WAKE = "OSSys Helper", "configure-helper", "helper:answered"
# (The newest first, whichever release of OSSys this is.)
GET = "https://github.com/ossyscloud/ossys/releases?q=helper&expanded=true"
USES = {"network": "programs reach the internet from this computer. See Configure ▸ Network.",
        "models": "language models on this computer. Choose one in Configure ▸ Angus.",
        "usage": "how busy the whole computer is. See Configure ▸ Usage."}
_watching = {}     # the other panes that are open, each to be told when the pairing or a service has changed


def call(what):
    """Does `what` with the interface: its answer, or None where it could not."""
    try:
        with ossys.lookup(INTERFACE) as h:
            return what(h)
    except (LookupError, ossys.Error, ossys.CallError):
        return None


def watch(pane, wake):
    _watching[pane] = wake


def unwatch(pane):
    _watching.pop(pane, None)


def provides(job):
    """Whether the app is paired with and has this on, as it last said."""
    return bool((s := call(lambda h: h.status_for(job))) and s["paired"])


def service(job, without):
    """What another section says of one of the app's services: lines, `without` where it is not there."""
    have = call(lambda h: h.services()) or []
    it = next((s for s in have if s["name"] == job), None)
    if it is None:
        return [without, "This browser is not paired with OSSys Helper, the app for Windows 11. Pair it in its own section."]
    if not it["on"]:
        return [without, f"{it['title']} is off in OSSys Helper. Turn it on in the app's window, then press Refresh in its section here."]
    return [f"OSSys Helper provides this. {(call(lambda h: h.status_for(job)) or {}).get('message', '')}".strip()]


def button(name):
    """The button that leads here from another section."""
    return {"kind": "button", "name": name, "label": "OSSys Helper...", "options": ["here"]}


def open_section():
    wimp.offer_file(TITLE, "configure")


class Form:
    """The pane, as Configure's other forms are."""

    def __init__(self):
        self.pane, self.said, self.doing, self.number, self.turn = None, "", "", "", 0
        self.claim = wimp.claim_files([CLAIM])
        s = call(lambda h: h.status())
        if s and s["number"]:
            call(lambda h: h.cancel())
        if call(lambda h: h.services()):
            self.begin("refresh")

    def controls(self):
        label = lambda t: [{"kind": "label", "label": w} for w in textwrap.wrap(t, 95)]
        b = lambda name, text: {"kind": "button", "name": name, "label": text}
        out = [{"kind": "heading", "label": "OSSys Helper on this computer"}]
        help_ = {"kind": "button", "name": "help", "label": "Help"}
        s, have = call(lambda h: h.status()), call(lambda h: h.services())
        if s is None or have is None:
            return [*out, *label("It is not there for Configure (the Net module's ossys:helper interface)."), help_]
        if self.doing == "pair":
            return [*out, *label(f"OSSys Helper asks about this site, and shows the number {self.number}. If its window shows the same number, press Yes there." if self.number
                                 else "Asking OSSys Helper. If the browser asks whether this site may reach this computer (or apps on this device), allow it."), b("cancel", "Stop asking"), help_]
        if self.said:
            out += label(self.said)
        if not have:
            return [*out, *label("An app for Windows 11 that does for OSSys what a web page cannot. Start it on this computer, tick there what it may provide, then press Pair."),
                    b("pair", "Pair"), b("get", "Get the app..."), *([b("forget", "Forget")] if s["paired"] else []), help_]
        try:
            with ossys.lookup("ossys:helper/about@0.4") as about:
                version = about.version()
        except (LookupError, ossys.Error, ossys.CallError):
            version = ""
        out += label(f"This browser is paired with OSSys Helper{version and ' v'}{version}. You choose what it provides in the app's own window. Press Refresh after a change there.")
        out.append({"kind": "heading", "label": "What it provides"})
        for it in have:
            # (How networking stands is said here too: that its list of addresses holds while it is away, and that Forget lifts that.)
            out += label(f"{it['title']}: {'on' if it['on'] else 'off'} ({USES.get(it['name'], '').partition('. ')[0]}). {USES.get(it['name'], '').partition('. ')[2]} {s['message'] if it['name'] == 'network' else ''}".strip())
        if not any(it["on"] for it in have):
            out += label("Nothing is on. Open the app, turn on what you want in its tabs, then press Refresh.")
        return [*out, b("refresh", "Asking..." if self.doing else "Refresh"), b("pair", "Pair again"), b("forget", "Forget"), b("get", "Newer versions..."), help_]

    def attach(self, pane):
        self.pane = pane

    def refresh(self):
        if self.pane is not None:
            wimp.set_controls(self.pane, self.controls())

    def begin(self, what):
        self.doing, self.number, self.said, self.turn = what, "", "", self.turn + 1
        threading.Thread(target=self.work, args=(what, self.turn), daemon=True).start()

    def work(self, what, turn):
        def tell(**now):
            if turn == self.turn:
                self.__dict__.update(now)
                wimp.offer_file(WAKE, CLAIM)
        try:
            with ossys.lookup(INTERFACE) as h:
                if what == "refresh":
                    h.refresh()
                else:
                    tell(number=h.pair())
                    h.outcome()
            tell(doing="", number="", said="")
        except (LookupError, ossys.Error, ossys.CallError) as e:
            why = str(getattr(e, "code", None) or e)
            tell(doing="", number="", said=f"{why} What it last said is below." if what == "refresh" else why)

    def handle(self, event):
        kind, target, text = event["kind"], event["target"], event["text"]
        if kind == "file-offered" and text == WAKE:
            self.refresh()
            if not self.doing:
                for wake in list(_watching.values()):
                    wake()
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind != "form-button":
            return True
        if text in ("pair", "refresh") and not self.doing:
            self.begin(text)
        elif text == "cancel":
            self.turn += 1
            self.doing, self.number, self.said = "", "", "It was left off."
            call(lambda h: h.cancel())
        elif text == "forget":
            self.turn += 1
            self.doing = ""
            try:
                with ossys.lookup(INTERFACE) as h:
                    h.forget()
                self.said = "Forgotten, here and in OSSys Helper if it is running."
            except (LookupError, ossys.Error, ossys.CallError) as e:
                self.said = f"Not done: {e}"
            for wake in list(_watching.values()):
                wake()
        elif text == "get":
            try:
                wimp.open_url(GET)
            except (ossys.Error, ossys.CallError) as e:
                self.said = f"The page of the app cannot be opened: {e}"
        elif text == "help":
            helppage.open_page("Helper.html")
        self.refresh()
        return True

    def close(self):
        self.turn += 1
        if self.doing == "pair":
            call(lambda h: h.cancel())
        self.claim.close()
        self.pane = None
