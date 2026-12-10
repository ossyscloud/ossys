"""Window templates: windows designed in !WinEd, kept in a JSON file, made by name.

    from ossys import templates, wimp

    t = templates.load(APP + "/Templates")
    w = t.create("connection", values={"host": "example.org"})
    while True:
        e = templates.event(wimp.poll())         # the event, naming the gadget
        if e and e.kind == "clicked" and e.name == "save":
            print(w.get("host")); w.close(); break

A Templates file:

    {"format": "ossys-templates", "version": 1,
     "windows": {"connection": {"title": "Connection", "layout": "absolute", "width": 320, "height": 120,
                                "flags": {"closable": true}, "help": "",
                                "gadgets": [{"type": "field", "name": "host", "text": "Host",
                                             "x": 0, "y": 0, "width": 300, "height": 26}, ...]}}}

A window's body (everything under its name) is what a Toolbox "Window" object will hold. It may
say where the window opens: "x" and "y", its contents' top left on the desktop (as create-canvas-with
places a canvas); create(..., x=, y=) overrides them, and create(..., beside=w) opens it next to
another of the program's windows instead (the desktop picks the side where it fits, clear of others).
Gadget types: label, heading, button, option, radio, field, number, popup, display, labelbox,
sprite, slider. Keys: type, name, text, value, options, validation, group (radios), help, x, y, width,
height (an absolute window), join (an auto window: on the row of the one before) and span (its share).
A field's or number's "validation" is {"allow": "0-9", "length": 3, "min": 1,
"max": 256, "required": true, "message": "..."}: the desktop keeps typing to allow and length, and
check() says whether the window's values keep to all of it (the Toolbox checks before a button whose
"validate" is true is reported).
Events (event()): Event(kind, name, value, window) with kind "clicked" (a button), "changed" (a
gadget's value, in value), "closed", "edited" (edit mode: value is the wimp event's text), or "text"
(edit mode, desktop 0.22: the user edited the gadget's text in place, the new text in value; for a
field or number its value, else its text).
"""

import json
from collections import namedtuple

import ossys

__all__ = ["load", "loads", "Templates", "TemplateWindow", "Event", "event", "controls", "check", "KINDS", "GADGET_KEYS", "WINDOW_KEYS", "VALIDATION_KEYS", "dumps"]

FORMAT = "ossys-templates"
# A gadget's type as the file names it, and the control kind the desktop knows it by.
KINDS = {"label": "label", "heading": "heading", "button": "button", "option": "tick", "radio": "radio",
         "field": "field", "number": "number", "popup": "choice", "display": "display",
         "labelbox": "label-box", "sprite": "sprite", "slider": "slider"}
# The order keys are written in (dumps), so that a file saved twice is the same.
WINDOW_KEYS = ["title", "layout", "x", "y", "width", "height", "flags", "help", "gadgets"]
GADGET_KEYS = ["type", "name", "text", "value", "options", "validation", "validate", "event", "group", "help", "x", "y", "width", "height", "join", "span"]
VALIDATION_KEYS = ["allow", "length", "min", "max", "required", "message"]

Event = namedtuple("Event", "kind name value window")

_service = None
_windows = {}


def _wimp():
    global _service
    if _service is None:
        _service = ossys.lookup("ossys:desktop/wimp@0.24")
    return _service


def _id(w):
    """A window's id, from a template window, a wimp window or the number itself."""
    if w is None or isinstance(w, int):
        return w
    return w.id if isinstance(w, TemplateWindow) else w.id()


def controls(body, values=None, options=None, x=None, y=None, beside=None):
    """A window body's gadgets as create-form-with's placed controls, and its form options (with where it opens:
    beside that window, else at x, y, else where the body says, else where the desktop chooses)."""
    values, options = values or {}, options or {}
    absolute = body.get("layout", "auto") == "absolute"
    out = []
    for g in body.get("gadgets", []):
        kind = KINDS.get(g.get("type", ""))
        if kind is None:
            raise ValueError(f"gadget {g.get('name', '?')!r}: no such type {g.get('type')!r}")
        name = str(g.get("name", ""))
        value = values.get(name, g.get("value", ""))
        if kind == "tick" and isinstance(value, bool):
            value = "on" if value else "off"
        out.append({"control": {"kind": kind, "name": name, "label": str(g.get("text", "")), "value": str(value),
                                "options": [str(o) for o in options.get(name, g.get("options", []))]},
                    "x": int(g.get("x", 0)), "y": int(g.get("y", 0)),
                    "width": int(g.get("width", 0) if absolute else g.get("span", 0)),
                    "height": int(g.get("height", 0)), "next_to": bool(g.get("join", False)) and not absolute,
                    "group": str(g.get("group", "")), "help": str(g.get("help", ""))})
    flags = body.get("flags", {})
    rules = [{"name": str(g.get("name", "")), "allow": str(v.get("allow", "")), "most": max(0, int(v.get("length", 0)))}
             for g in body.get("gadgets", []) for v in [g.get("validation")] if isinstance(v, dict) and (v.get("allow") or v.get("length"))]
    form = {"absolute": absolute, "width": int(body.get("width", 0)) if absolute else 0,
            "height": int(body.get("height", 0)) if absolute else 0, "closable": bool(flags.get("closable", True))}
    if rules:
        form["validation"] = rules
    if beside is not None:
        form["beside"] = _id(beside)
    elif x is not None and y is not None:
        form["x"], form["y"] = int(x), int(y)
    elif isinstance(body.get("x"), (int, float)) and isinstance(body.get("y"), (int, float)):
        form["x"], form["y"] = int(body["x"]), int(body["y"])
    return out, form


class TemplateWindow:
    """A window made from a template: its gadgets' values by name."""

    def __init__(self, name, body, title=None, values=None, options=None, x=None, y=None, beside=None):
        self.name, self.body = name, json.loads(json.dumps(body))
        self.options = dict(options or {})
        placed, form = controls(self.body, values, self.options, x, y, beside)
        self.placed, self.form = placed, form
        self.window = _wimp().create_form_with(title or self.body.get("title", name), placed, form)
        self.id = self.window.id()
        if self.body.get("help"):
            self.window.set_help(self.body["help"])
        if self.body.get("flags", {}).get("ask-close"):
            self.window.set_ask_close(True)
        _windows[self.id] = self

    def values(self):
        """Every gadget's value, by name, as the user has left it."""
        return dict(self.window.get_values())

    def get(self, name):
        return self.values().get(name, "")

    def set(self, name=None, value=None, /, **more):
        """Sets gadgets' values: set("host", "x"), set(host="x", port="22"), or set({"host": "x"}). Only those gadgets
        change: the others keep what the user has left in them, and the keyboard stays where it is."""
        if isinstance(name, dict):
            more.update(name)
        elif name is not None:
            more[name] = value
        self._apply(more)

    def set_options(self, name, options):
        """Sets a gadget's options (a pop-up's choices; a number's or a slider's least and most)."""
        self.options[name] = list(options)
        self._apply({}, (name,))

    def _apply(self, more, options=()):
        # Only the gadgets named are changed (update-controls, desktop 0.23): the others keep what the user left in them.
        changed = []
        for c in self.placed:
            n = c["control"]["name"]
            if n not in more and n not in options:
                continue
            if n in more:
                v = more[n]
                c["control"]["value"] = ("on" if v else "off") if isinstance(v, bool) else str(v)
            else:
                # (Its options alone: its value as the user has left it.)
                c["control"]["value"] = self.values().get(n, c["control"]["value"])
            if n in self.options:
                c["control"]["options"] = [str(o) for o in self.options[n]]
            changed.append(c["control"])
        if changed:
            self.window.update_controls(changed)

    def set_title(self, title):
        self.window.set_title(title)

    def check(self, values=None):
        """Whether the gadgets' values keep to their validation: None if they do, else (gadget, why) for the first that
        does not (its "message", or a sentence made from the rules)."""
        values = self.values() if values is None else values
        for g in self.body.get("gadgets", []):
            why = check(g, values.get(str(g.get("name", "")), ""))
            if why:
                return str(g.get("name", "")), why
        return None

    def close(self):
        _windows.pop(self.id, None)
        self.window.close()


class Templates:
    """The windows of a Templates file, by name."""

    def __init__(self, data):
        if data.get("format") != FORMAT:
            raise ValueError(f"not a templates file (format {data.get('format')!r})")
        self.data = data
        self.windows = data.get("windows", {})

    def names(self):
        return list(self.windows)

    def body(self, name):
        return self.windows[name]

    def create(self, name, title=None, values=None, options=None, x=None, y=None, beside=None):
        """Opens the window `name` (title, gadgets' values and options as given, else as the file has them), where
        it says (x and y: its contents' top left on the desktop; beside: next to that window), else where the file says."""
        if name not in self.windows:
            raise KeyError(f"no window {name!r} in the templates")
        return TemplateWindow(name, self.windows[name], title, values, options, x, y, beside)


def _allowed(allow):
    """The characters a validation's "allow" lets in: single characters and ranges ("0-9a-f"; "-" first or last is itself)."""
    out, cs, i = [], list(allow), 0
    while i < len(cs):
        if i + 2 < len(cs) and cs[i + 1] == "-":
            out.append((min(cs[i], cs[i + 2]), max(cs[i], cs[i + 2])))
            i += 3
        else:
            out.append((cs[i], cs[i]))
            i += 1
    return lambda ch: any(a <= ch <= b for a, b in out)


def _number(n):
    return str(int(n)) if float(n).is_integer() else str(n)


def check(gadget, value):
    """Why a value does not keep to a gadget's validation (None if it does, or the gadget has none)."""
    v = gadget.get("validation")
    if not isinstance(v, dict):
        return None
    value, label = str(value), str(gadget.get("text") or gadget.get("name", "")).rstrip(":")
    lo, hi = v.get("min"), v.get("max")
    if lo is not None and hi is not None:
        what = f"a number from {_number(lo)} to {_number(hi)}"
    elif lo is not None or hi is not None:
        what = f"a number of at least {_number(lo)}" if lo is not None else f"a number of at most {_number(hi)}"
    else:
        what = None
    bad = False
    if value.strip() == "":
        bad, what = bool(v.get("required")), what or "given"
    else:
        if v.get("allow") and not all(map(_allowed(str(v["allow"])), value)):
            bad, what = True, what or f"made of the characters {v['allow']}"
        if v.get("length") and len(value) > int(v["length"]):
            bad, what = True, what or f"at most {int(v['length'])} characters long"
        if lo is not None or hi is not None:
            try:
                n = float(value)
                bad = bad or (lo is not None and n < float(lo)) or (hi is not None and n > float(hi))
                bad = bad or (isinstance(lo, int) and isinstance(hi, int) and not n.is_integer())
            except ValueError:
                bad = True
    if not bad:
        return None
    return str(v.get("message") or f"{label} must be {what}.")


def loads(text):
    return Templates(json.loads(text))


def load(path):
    with open(path, encoding="utf-8") as f:
        return loads(f.read())


def event(e):
    """A wimp event for a window made from a template, naming the gadget; None for any other."""
    w = _windows.get(e.get("target"))
    if w is None:
        return None
    kind = e["kind"]
    if kind == "form-button":
        return Event("clicked", e["text"], "", w)
    if kind == "form-changed":
        return Event("changed", e["text"], w.get(e["text"]), w)
    if kind == "window-closed":
        _windows.pop(w.id, None)
        return Event("closed", "", "", w)
    if kind == "controls-edited":
        if e["index"] == 3:
            name, _, text = e["text"].partition("\t")
            return Event("text", name, text, w)
        return Event("edited", "", e["text"], w)
    return None


def _ordered(obj, keys):
    return {k: obj[k] for k in keys if k in obj} | {k: obj[k] for k in obj if k not in keys}


def dumps(data):
    """A templates file as text: pretty, keys in a fixed order."""
    out = {"format": FORMAT, "version": data.get("version", 1), "windows": {}}
    for name, body in data.get("windows", {}).items():
        b = _ordered(body, WINDOW_KEYS)
        if "gadgets" in b:
            b["gadgets"] = [_ordered(g, GADGET_KEYS) for g in b["gadgets"]]
            for g in b["gadgets"]:
                if isinstance(g.get("validation"), dict):
                    g["validation"] = _ordered(g["validation"], VALIDATION_KEYS)
        out["windows"][name] = b
    return json.dumps(out, indent=2, ensure_ascii=False) + "\n"
