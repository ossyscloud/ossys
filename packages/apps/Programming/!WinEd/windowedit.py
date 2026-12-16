r"""The window editor WinEd and ResEd share: a window template edited in place, with its palette,
the selected gadget's properties, the window's own properties and a history of changes to undo.

WinEd edits the windows of a Templates file with it, ResEd the Window objects of a Res file. Each has documents (a file
open in a window of its own) that give the editor:

    doc.windows         the file's window bodies by name (each a dict the editor changes in place)
    doc.id              the id of the document's window (the window being edited opens beside it)
    doc.record()        before a change: what Undo goes back to (History below)
    doc.changed()       after it
    doc.undo(redo)      Undo, Redo
    doc.show()          shows the file's list again
    doc.menus()         the Menu objects a window may name (a Res file), or None (a Templates file)

and the application gives `say(message)`. The editor's own windows (Gadgets, the gadget's and the window's properties)
are windows of the Templates file beside this module, WinEd's.
"""

import copy
import itertools
import os
import time

from ossys import templates

OWN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "Templates")
TYPES = list(templates.KINDS)
GEOMETRY = ("x", "y", "width", "height")
# How many changes a file can take back; each state of a file has a number of its own (the one saved: unchanged).
HISTORY = 100
SERIALS = itertools.count(1)
# Keys of the window being edited (edit mode passes function keys and keys with Ctrl to the editor).
# Typing in one property is one change to undo: it ends when another property (or anything else) is changed, or after
# this long without a key.
BURST_S = 1.0
UNDO_KEYS = {"F8": False, "Ctrl+z": False, "F9": True, "Ctrl+Shift+z": True, "Ctrl+y": True}
NEW_SIZES = {"label": (120, 24), "button": (84, 26), "option": (140, 24), "radio": (120, 24), "field": (220, 26),
             "number": (160, 26), "popup": (220, 26), "display": (220, 26), "labelbox": (240, 120), "sprite": (34, 34),
             "slider": (200, 24), "heading": (220, 24)}
NO_MENU = "(none)"


def numbers(text, keep=0):
    try:
        return int(float(text))
    except (TypeError, ValueError):
        return keep


def number_or_none(text):
    """A validation's least or most: a whole number where it is one, else a fraction; None for nothing."""
    try:
        n = float(str(text).strip())
    except ValueError:
        return None
    return int(n) if n.is_integer() else n


def snap(n, grid):
    return max(0, round(n / grid) * grid)


class History:
    """Undo and redo for a document: states of its `data` (with the window being edited and its selection), newest last.
    The document gives `data`, `ed` (the application, whose `editor` is the WindowEditor), `title()`, `window`, and
    `restored()`, called after Undo or Redo to show the file as it now is."""

    def init_history(self):
        self.undos, self.redos, self.was_redos, self.serial, self.saved = [], [], [], 0, 0
        self.burst, self.burst_at = None, 0.0

    @property
    def modified(self):
        return self.serial != self.saved

    # What a state of the file is: its `data` by default; a document of several files (ResEd's) says otherwise.
    def snap(self):
        return copy.deepcopy(self.data)

    def same(self, snap):
        return snap == self.data

    def put(self, snap):
        self.data = snap

    def state(self):
        e = self.ed.editor.editing
        here = e if e and e.doc is self else None
        return self.snap(), self.serial, here.name if here else None, list(here.selected) if here else []

    def record(self):
        """Before a change to the file: what Undo goes back to."""
        self.undos.append(self.state())
        del self.undos[:-HISTORY]
        self.was_redos, self.redos = self.redos, []
        self.serial = next(SERIALS)
        self.burst = None

    def record_typing(self, key):
        """Before a change made as the user types in a property (`key`: which): a change of its own only at the start of a
        burst of typing in it."""
        now = time.monotonic()
        if self.burst == key and now - self.burst_at < BURST_S and self.undos:
            self.burst_at = now
            return
        self.record()
        self.burst, self.burst_at = key, now

    def changed(self):
        """After a change to the file (recorded before it). One that changed nothing after all is forgotten."""
        if self.undos and self.same(self.undos[-1][0]):
            self.serial = self.undos.pop()[1]
            self.redos = self.was_redos
            self.burst = None
        self.window.set_title(self.title())

    def undo(self, redo=False):
        """Takes back the last change (redo: puts back the last taken back), in whichever of the file's editors it was made."""
        take, keep = (self.redos, self.undos) if redo else (self.undos, self.redos)
        if not take:
            return
        keep.append(self.state())
        self.burst = None
        snap, self.serial, name, selected = take.pop()
        self.put(snap)
        self.window.set_title(self.title())
        self.restored()
        self.ed.editor.restored(self, name, selected)


class Editing:
    """The window being edited, shown as a program would show it, in edit mode."""

    def __init__(self, editor, doc, name, grid):
        self.editor, self.doc, self.name, self.grid = editor, doc, name, grid
        self.selected, self.measured = [], {}
        placed, form = self.controls()
        # (Beside the file's window, wherever the template itself would open.)
        form = {**{k: v for k, v in form.items() if k not in ("x", "y")}, "beside": doc.id}
        self.window = templates._wimp().create_form_with(f"{name} (editing)", placed, form)
        self.id = self.window.id()
        self.window.edit_controls(True, grid)

    @property
    def body(self):
        return self.doc.windows[self.name]

    @property
    def gadgets(self):
        return self.body.setdefault("gadgets", [])

    def gadget(self, name):
        return next((g for g in self.gadgets if g.get("name") == name), None)

    def controls(self):
        placed, form = templates.controls(self.body)
        # (Being edited, it can always be closed, whatever it will have.)
        return placed, {**form, "closable": True}

    def refresh_gadget(self, name):
        """Shows one gadget again where it stands (its text, value, options or type changed): the others untouched."""
        placed, _ = self.controls()
        c = next((p["control"] for p in placed if p["control"]["name"] == name), None)
        if c is not None:
            self.window.update_controls([c])

    def refresh(self):
        placed, form = self.controls()
        self.window.set_form(placed, form)
        if self.body.get("layout", "auto") != "absolute":
            # (To be told where an auto window's gadgets are shown, for a switch to absolute.)
            self.window.edit_controls(True, self.grid)

    def edited(self, why, text):
        if why == 3:
            # A gadget's text edited in place (a double-click): a field's or number's value, any other's text.
            name, _, new = text.partition("\t")
            return self.retext(name, new)
        rows = [line.split("\t") for line in text.split("\n") if line]
        places = {r[0]: [int(v) for v in r[1:5]] for r in rows if len(r) == 5}
        if why == 2:
            self.measured = places
            return
        self.selected = list(places)
        if why == 1 and self.body.get("layout") == "absolute":
            # Where the user put them is where they go (the owner decides: the editor always agrees).
            self.doc.record()
            for name, place in places.items():
                g = self.gadget(name)
                if g is not None:
                    g.update(zip(GEOMETRY, place))
            self.doc.changed()
            self.refresh()
        self.editor.show_properties()

    def retext(self, name, new):
        g = self.gadget(name)
        if g is None or g.get("type") in ("popup", "sprite", "slider"):
            return
        key = "value" if g.get("type") in ("field", "number") else "text"
        self.doc.record()
        if new:
            g[key] = new
        else:
            g.pop(key, None)
        self.selected = [name]
        self.doc.changed()
        self.refresh()
        self.editor.show_properties()

    def add(self, kind, at=None):
        """A new gadget: below the others, or (dragged from the palette) where it was let go: there in an absolute window, to
        the grid; in an auto window at the nearest place in order."""
        names = {g.get("name") for g in self.gadgets}
        n = 1
        while f"{kind}{n}" in names:
            n += 1
        w, h = NEW_SIZES.get(kind, (120, 24))
        bottom = max((g.get("y", 0) + g.get("height", 0) for g in self.gadgets), default=0)
        label = {"labelbox": "Label box", "popup": "Pop-up"}.get(kind, kind.capitalize())
        g = {"type": kind, "name": f"{kind}{n}", "text": "" if kind in ("field", "number", "slider", "sprite") else label,
             "x": 8, "y": bottom + 8, "width": w, "height": h}
        if kind == "sprite":
            g["value"] = "!wined"
        if kind == "popup":
            g["options"], g["value"] = ["One", "Two"], "One"
        self.doc.record()
        index = len(self.gadgets)
        if at is not None and self.body.get("layout") == "absolute":
            g["x"], g["y"] = snap(at[0], self.grid), snap(at[1], self.grid)
        elif at is not None:
            index = self.order_at(*at, g)
        self.gadgets.insert(index, g)
        self.selected = [g["name"]]
        self.doc.changed()
        self.refresh()
        self.editor.show_properties()

    def order_at(self, x, y, new):
        """Where in an auto window's order a gadget let go at x, y goes: before the first gadget shown below that point, or
        on its row and to the right of it (then on that row too)."""
        for i, g in enumerate(self.gadgets):
            at = self.measured.get(g.get("name"))
            if not at:
                continue
            gx, gy, gw, gh = at
            if y < gy:
                return i
            if y < gy + gh and x < gx + gw / 2:
                if g.get("join"):
                    new["join"] = True
                else:
                    g["join"] = True
                return i
        return len(self.gadgets)

    def delete(self):
        self.doc.record()
        self.body["gadgets"] = [g for g in self.gadgets if g.get("name") not in self.selected]
        self.selected = []
        self.doc.changed()
        self.refresh()
        self.editor.show_properties()

    def close(self):
        self.window.close()


def _extended(body, extra):
    """A properties window's body with more gadgets at its end."""
    body = copy.deepcopy(body)
    body["gadgets"] += extra
    return body


class WindowEditor:
    """One window being edited at a time, with its palette and properties windows. `res`: the Toolbox's additions (a
    gadget's event and validate, the window's menu)."""

    def __init__(self, app, res=False):
        self.app, self.res = app, res
        self.own = templates.load(OWN)
        self.editing = self.palette = self.props = self.wprops = None
        gadget, window = self.own.body("gadget"), self.own.body("window")
        if res:
            gadget = _extended(gadget, [
                {"type": "field", "name": "event", "text": "Event", "help": "The name its click or change is reported by (empty: <object>.<gadget>.clicked or .changed)."},
                {"type": "option", "name": "validate", "text": "Checks values first", "join": True,
                 "help": "A button: its click is reported only when every gadget keeps to its validation, else a message says why."}])
            window = _extended(window, [{"type": "popup", "name": "menu", "text": "Menu", "options": [NO_MENU],
                                             "help": "The Menu object its menu button shows."}])
        self.gadget_body, self.window_body = gadget, window

    def edit(self, doc, name):
        self.stop()
        grid = numbers(self.palette.get("grid"), 4) if self.palette else 4
        # The window being edited beside the file's window and the palette beside it; the properties windows open beside
        # them when wanted. Then the window being edited has the keyboard (the arrow keys move what is selected).
        self.editing = Editing(self, doc, name, grid)
        self.palette = self.own.create("palette", beside=self.editing.window)
        self.editing.window.focus()
        self.show_properties()

    def stop(self):
        if self.editing:
            self.editing.close()
            self.editing = None
        for w in (self.palette, self.props, self.wprops):
            if w:
                w.close()
        self.palette = self.props = self.wprops = None

    def is_editing(self, doc, name=None):
        e = self.editing
        return bool(e and e.doc is doc and (name is None or e.name == name))

    # -- Changes made elsewhere --

    def restored(self, doc, name, selected):
        """After Undo or Redo in `doc`: the window being edited as it was then (a rename taken back, too); gone, editing stops."""
        e = self.editing
        if not (e and e.doc is doc):
            return
        name = name if name in doc.windows else e.name
        if name not in doc.windows:
            return self.stop()
        e.name = name
        e.selected = [n for n in selected if e.gadget(n) is not None]
        e.window.set_title(f"{name} (editing)")
        e.refresh()
        self.show_properties()

    def renamed(self, doc, old, new):
        if self.is_editing(doc, old):
            self.editing.name = new
            self.editing.window.set_title(f"{new} (editing)")
            self.show_properties()

    def deleted(self, doc, name):
        if self.is_editing(doc, name):
            self.stop()

    def closed(self, doc):
        if self.is_editing(doc):
            self.stop()

    # -- Properties --

    def show_properties(self):
        """The selected gadget's properties, in a window titled by its name, open only while a gadget is selected; and the
        window's own properties, if that window is open."""
        e = self.editing
        if not e:
            return
        if self.wprops:
            b = e.body
            self.wprops.set_title(f"Window {e.name} - properties")
            values = {"wtitle": b.get("title", ""), "layout": b.get("layout", "auto"), "wwidth": b.get("width", 0),
                      "wheight": b.get("height", 0), "wx": b.get("x", ""), "wy": b.get("y", ""),
                      "closable": b.get("flags", {}).get("closable", True), "whelp": b.get("help", "")}
            if self.res:
                self.wprops.set_options("menu", [NO_MENU] + (e.doc.menus() or []))
                values["menu"] = b.get("menu") or NO_MENU
            self.wprops.set(values)
        g = e.gadget(e.selected[0]) if e.selected else None
        if g is None:
            if self.props:
                self.props.close()
                self.props = None
            return
        # (With several selected, it is the first that is shown and changed.)
        title = f"{g['name']} - properties" if len(e.selected) == 1 else f"{g['name']} (first of {len(e.selected)}) - properties"
        if self.props is None:
            self.props = templates.TemplateWindow("gadget", self.gadget_body, title, beside=e.window)
            e.window.focus()
        else:
            self.props.set_title(title)
        v = g.get("validation") if isinstance(g.get("validation"), dict) else {}
        values = {"name": g.get("name", ""), "type": g.get("type", "label"), "text": g.get("text", ""),
                  "value": ("on" if g["value"] else "off") if isinstance(g.get("value"), bool) else str(g.get("value", "")),
                  "options": ", ".join(str(o) for o in g.get("options", [])), "group": g.get("group", ""), "help": g.get("help", ""),
                  "x": g.get("x", 0), "y": g.get("y", 0), "width": g.get("width", 0), "height": g.get("height", 0),
                  "join": bool(g.get("join", False)), "span": g.get("span", 0),
                  "allow": v.get("allow", ""), "length": v.get("length", 0), "vmin": v.get("min", ""), "vmax": v.get("max", ""),
                  "required": bool(v.get("required", False)), "message": v.get("message", "")}
        if self.res:
            values |= {"event": g.get("event", ""), "validate": bool(g.get("validate", False))}
        self.props.set(values)

    def show_window_properties(self):
        e = self.editing
        if not e:
            return
        if self.wprops is None:
            self.wprops = templates.TemplateWindow("window", self.window_body, f"Window {e.name} - properties", beside=e.window)
        self.show_properties()

    @staticmethod
    def _whole(text, empty=None):
        """A property that must be a whole number: the number, `empty` for nothing typed, or False when it is not one."""
        text = str(text).strip()
        if text == "":
            return empty
        try:
            return int(text)
        except ValueError:
            return False

    @staticmethod
    def _say_bad(window, bad):
        """What was typed and is not taken (yet), on the properties window's status line; nothing when all is taken."""
        window.window.set_status(f"Not a number, so not applied: {', '.join(bad)}" if bad else "")

    def apply_window(self, key):
        """The window's properties as they stand in its properties window, applied as they are changed (`key`: the one
        changed). A number that is not one is left as it was until it is."""
        e = self.editing
        if not (e and self.wprops):
            return
        v = self.wprops.values()
        nums = {k: self._whole(v[k], empty) for k, empty in (("wwidth", 0), ("wheight", 0), ("wx", None), ("wy", None))}
        bad = [{"wwidth": "Width", "wheight": "Height", "wx": "X", "wy": "Y"}[k] for k, n in nums.items() if n is False]
        self._say_bad(self.wprops, bad)
        e.doc.record_typing(("window", e.name, key))
        b = e.body
        was = b.get("layout", "auto")
        b["title"] = v["wtitle"]
        b["layout"] = v["layout"] if v["layout"] in ("absolute", "auto") else "auto"
        for k, to in (("wwidth", "width"), ("wheight", "height")):
            if nums[k] is not False:
                b[to] = nums[k]
        b.setdefault("flags", {})["closable"] = v["closable"] == "on"
        # Where it opens: both X and Y, or (either empty) where the desktop chooses.
        x, y = nums["wx"], nums["wy"]
        if x is False or y is False:
            pass
        elif x is not None and y is not None:
            b["x"], b["y"] = x, y
        else:
            b.pop("x", None)
            b.pop("y", None)
        for k, value in (("help", v["whelp"]), ("menu", v.get("menu", NO_MENU) if self.res else b.get("menu", ""))):
            if value and value != NO_MENU:
                b[k] = value
            else:
                b.pop(k, None)
        if was == "auto" and b["layout"] == "absolute":
            # Each gadget where it was shown.
            for g in e.gadgets:
                if g.get("name") in e.measured:
                    g.update(zip(GEOMETRY, e.measured[g["name"]]))
        e.doc.changed()
        if key in ("layout", "wwidth", "wheight", "closable"):
            e.refresh()

    # What changing a gadget's property does to the window being edited: these remake the gadget where it stands
    # (update-controls), those that place it set the window's form again; the rest are not shown in it.
    REMAKE = ("type", "text", "value", "options")
    REPLACE = ("name", "x", "y", "width", "height", "join", "span", "group")

    def apply(self, key):
        """The selected gadget's properties as they stand in its properties window, applied as they are changed (`key`:
        the one changed). A number that is not one, or a name another gadget has, is left as it was until it is right."""
        e = self.editing
        if not (e and self.props):
            return
        v = self.props.values()
        g = e.gadget(e.selected[0]) if e.selected else None
        if g is None:
            return
        nums = {k: self._whole(v[k], 0) for k in (*GEOMETRY, "span", "length")}
        bad = [{"x": "X", "y": "Y", "width": "Width", "height": "Height", "span": "Share of row", "length": "Most characters"}[k]
               for k, n in nums.items() if n is False]
        least, most = number_or_none(v["vmin"]), number_or_none(v["vmax"])
        bad += [label for label, text, n in (("Least", v["vmin"], least), ("Most", v["vmax"], most)) if str(text).strip() and n is None]
        name = v["name"].strip() or g["name"]
        taken = name != g["name"] and e.gadget(name) is not None
        self._say_bad(self.props, bad)
        if taken:
            self.props.window.set_status(f"There is already a gadget '{name}': the name is not applied.")
            name = g["name"]
        e.doc.record_typing(("gadget", e.name, e.gadgets.index(g), key))
        was = g["name"]
        g["name"] = name
        e.selected = [name] + [n for n in e.selected[1:] if n != name]
        g["type"] = v["type"] if v["type"] in TYPES else g["type"]
        for k in ("text", "value", "group", "help") + (("event",) if self.res else ()):
            if v[k]:
                g[k] = v[k]
            else:
                g.pop(k, None)
        options = [o.strip() for o in v["options"].split(",") if o.strip()]
        if options:
            g["options"] = options
        else:
            g.pop("options", None)
        for k in GEOMETRY:
            if nums[k] is not False:
                g[k] = nums[k]
        if v["join"] == "on":
            g["join"] = True
        else:
            g.pop("join", None)
        if nums["span"]:
            g["span"] = nums["span"]
        elif nums["span"] is not False:
            g.pop("span", None)
        if self.res:
            if v["validate"] == "on":
                g["validate"] = True
            else:
                g.pop("validate", None)
        # Validation: what typing is kept to, and what is checked.
        old = g.get("validation") if isinstance(g.get("validation"), dict) else {}
        rules = {"allow": v["allow"], "length": nums["length"] if nums["length"] is not False else old.get("length", 0),
                 "min": least if least is not None or not str(v["vmin"]).strip() else old.get("min"),
                 "max": most if most is not None or not str(v["vmax"]).strip() else old.get("max"),
                 "required": v["required"] == "on", "message": v["message"]}
        rules = {k: r for k, r in rules.items() if r not in ("", 0, None, False)}
        if rules:
            g["validation"] = rules
        else:
            g.pop("validation", None)
        e.doc.changed()
        if name != was:
            title = f"{name} - properties" if len(e.selected) == 1 else f"{name} (first of {len(e.selected)}) - properties"
            self.props.set_title(title)
        if key in self.REPLACE:
            e.refresh()
        elif key in self.REMAKE:
            e.refresh_gadget(name)

    # -- Events --

    def template_event(self, te):
        """An event of one of the editor's own windows (True), or not (False)."""
        if te.window is self.palette:
            if te.kind == "clicked" and te.name.startswith("add-") and self.editing:
                self.editing.add(te.name[4:])
            elif te.kind == "clicked" and te.name == "delete" and self.editing:
                self.editing.delete()
            elif te.kind == "changed" and te.name == "grid" and self.editing:
                self.editing.grid = max(1, numbers(te.value, 4))
                self.editing.window.edit_controls(True, self.editing.grid)
            elif te.kind == "clicked" and te.name == "window" and self.editing:
                self.show_window_properties()
            elif te.kind == "clicked" and te.name in ("undo", "redo") and self.editing:
                self.editing.doc.undo(te.name == "redo")
        elif self.props and te.window is self.props:
            if te.kind == "changed":
                self.apply(te.name)
            elif te.kind == "closed":
                self.props = None
        elif self.wprops and te.window is self.wprops:
            if te.kind == "changed":
                self.apply_window(te.name)
            elif te.kind == "closed":
                self.wprops = None
        else:
            return False
        return True

    def wimp_event(self, e):
        """An event of the window being edited (True), or not (False)."""
        if not (self.editing and e["target"] == self.editing.id):
            return False
        kind = e["kind"]
        if kind == "controls-edited":
            self.editing.edited(e["index"], e["text"])
        elif kind == "item-drop" and e["index"] == -2 and e["text"].startswith("add-"):
            # A gadget dragged from the palette, let go here.
            self.editing.add(e["text"][4:], (e["x"], e["y"]))
        elif kind == "key-press" and e["text"] in UNDO_KEYS:
            self.editing.doc.undo(UNDO_KEYS[e["text"]])
        elif kind == "key-press" and e["text"] == "Ctrl+s":
            self.editing.doc.save_now()
        elif kind == "window-closed":
            self.editing = None
            self.stop()
        return True
