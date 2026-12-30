"""Configure's Profiles section: which set of the settings of how things look this browser uses, and the sets there are.

A profile (ADR 0182) holds the theme, zoom, icon bar, pinboard, windows, how the Filer shows things, the look of the
Terminal and the applets, and the sound (PROFILE_OPTIONS in packages/abi/src/choices.ts); every other setting is the same
in all. The Filer keeps them and does all of this (`filer profile`, home.c): this only asks it. Each button acts at once.
"""

import json

import filer
from ossys import wimp
from wrapped import wrapped

PROFILE, HOME = "system.profile", "system.home"
DEVICES = {"phone": "a phone", "tablet": "a tablet", "computer": "a computer"}


def profiles():
    """The profiles there are, Main first: dicts of id, name, device, used and run (whether it has a !Run of its own). OSError if the Filer cannot say."""
    lines = [line.split("\t") for line in filer.ask("profile", "list")]
    return [{"id": f[0], "name": f[1], "device": f[2], "used": f[3] == "used", "run": f[4] == "run"} for f in lines if len(f) == 5]


def holds(names):
    """Whether a profile holds any of these options."""
    held = json.loads(wimp.get_option("system.profile-options") or "{}")
    return any(n in held for n in names)


def note(names):
    """The line at the foot of a pane that sets some of these options, while a profile other than Main is in use; "" if there is none to say."""
    if not wimp.get_option(PROFILE) or not holds(names):
        return ""
    try:
        name = next((p["name"] for p in profiles() if p["used"]), "")
    except OSError:
        name = ""
    return f"For the profile {name}." if name else ""


class Form:
    """The pane: `controls()` gives what it shows, `attach(pane)` and `refresh()` as Configure's other forms,
    `handle(event)` takes what is for it (True if it did), `close()` when it goes."""

    def __init__(self):
        self.pane = None
        self.chosen = None      # the id of the row chosen (None: the one in use)
        self.boxes = {}         # window id -> what the box's answer does
        self.watch = wimp.watch_options([PROFILE, HOME])

    def controls(self):
        out = [{"kind": "heading", "label": "Profiles"},
               {"kind": "label", "label": "A profile is a set of the settings of how things look and are arranged: the theme, zoom, icon bar, pinboard, windows, Filer, Terminal and sound. "
                                          "Give a phone or another computer one of its own, and changes on one no longer show on the other. Files, accounts, the network and every other setting are the same in all."}]
        provider, _, rest = wimp.get_option(HOME).partition(" ")
        if provider in ("", "memory") or not rest.startswith("online"):
            return wrapped(out + [{"kind": "label", "label": "Profiles are kept in your home folder, which is in memory now: connect your storage first, in Storage."
                                   if provider in ("", "memory") else "Profiles are kept in your home folder, which is not connected now."}])
        try:
            self.rows = profiles()
        except OSError as e:
            return wrapped(out + [{"kind": "label", "label": f"The profiles cannot be listed: {e}"}])
        row = self.row()
        off = lambda no: "disabled" if no else ""
        return wrapped(out + [
            {"kind": "radio", "name": "profile", "label": "Profile", "value": self.shown(row), "options": [self.shown(p) for p in self.rows]},
            {"kind": "button", "name": "delete", "label": "Delete...", "value": off(row["used"] or row["id"] == "main")},
            {"kind": "button", "name": "rename", "label": "Rename...", "value": off(row["id"] == "main")},
            {"kind": "button", "name": "copy", "label": "Copy..."},
            {"kind": "button", "name": "new", "label": "New..."},
            {"kind": "button", "name": "use", "label": "Use", "value": off(row["used"])},
            {"kind": "label", "label": "This browser remembers which it uses. New makes a copy of the one in use, and uses it."}])

    def row(self):
        return next((p for p in self.rows if p["id"] == self.chosen), None) or next((p for p in self.rows if p["used"]), self.rows[0])

    @staticmethod
    def shown(p):
        made = f", made on {DEVICES[p['device']]}" if p["device"] in DEVICES else ""
        return p["name"] + made + (" (in use here)" if p["used"] else "")

    @staticmethod
    def not_copied(p):
        return f"The start-up file of {p['name']}, its !Run, is not copied. " if p["run"] else ""

    def attach(self, pane):
        self.pane = pane

    def refresh(self):
        if self.pane is not None:
            wimp.set_controls(self.pane, self.controls())

    def ask(self, *words):
        """Has the Filer do it, says why if it does not, and shows the list as it then is."""
        try:
            filer.ask("profile", *words)
        except OSError as e:
            wimp.create_box("Message from Configure", f"{str(e)[:1].upper()}{str(e)[1:]}.")
        self.refresh()

    def named(self, message, button, name, *words):
        """Asks for a name, then has the Filer do `words` with it."""
        box = wimp.create_box("Message from Configure", message, name, ["Cancel", button])

        def done(index, text):
            if index == 1 and text.strip():
                self.chosen = None
                self.ask(*words, text.strip())
        self.boxes[box.id()] = done

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        if kind == "box-choice" and target in self.boxes:
            self.boxes.pop(target)(event.get("index", -1), event["text"])
            return True
        if kind == "option-changed" and event["text"] in (PROFILE, HOME):
            # (Other panes may be waiting for it too.)
            self.refresh()
            return False
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-changed" and event["text"] == "profile":
            said = dict(self.pane.get_values()).get("profile", "")
            self.chosen = next((p["id"] for p in self.rows if self.shown(p) == said), None)
            self.refresh()
            return True
        if kind != "form-button":
            return False
        row, what = self.row(), event["text"]
        if what == "use":
            self.ask("use", row["id"])
        elif what == "new":
            self.named(f"{self.not_copied(next(p for p in self.rows if p['used']))}A new profile, a copy of the one in use, for this browser to use. Its name:", "Make", "", "new")
        elif what == "copy":
            self.named(f"{self.not_copied(row)}A copy of {row['name']}. Its name:", "Copy", f"{row['name']} copy", "copy", row["id"])
        elif what == "rename":
            self.named(f"The new name for {row['name']}:", "Rename", row["name"], "rename", row["id"])
        elif what == "delete":
            box = wimp.create_box("Message from Configure", f"Delete the profile {row['name']}{' and its own start-up file, !Run' if row['run'] else ''}? A browser that uses it goes to Main.", None, ["Delete", "Cancel"])

            def done(index, _text):
                if index == 0:
                    self.chosen = None
                    self.ask("delete", row["id"])
            self.boxes[box.id()] = done
        return True

    def close(self):
        self.watch.close()
        self.pane = None
