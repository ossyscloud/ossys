#!/bin/python
r"""!ResEd: an application's Toolbox objects, designed on the desktop.

A Res file (JSON: a file called Res, or ending .res) holds an application's named objects: windows, menus, its icon,
its Info box, save boxes and the questions asked about unsaved work. A program loads it with the Toolbox runtime
(ossys.toolbox in Python, ossys/toolbox.h in C, "ossys/toolbox" on QuickJS) and hears what happens by name.

ResEd opens a file in a window listing its objects, each with its class's sprite and whether it is made when the file
is loaded ("auto"). Its menu: New object (a class), Rename, Duplicate, Delete, Auto-create, Open, Save, Save as, Undo,
Redo. An object dragged from one file's window to another's is copied there, with the objects it uses. Open (or a double-click) edits it:

  Window    in WinEd's window editor (windowedit.py, beside WinEd, which both programs use): edit mode, the Gadgets
            palette, the gadget's properties with its validation, event and validate, the window's own with its menu.
  Menu      the menu editor: its title, its entries in order (Add, Delete, Up, Down), and the chosen entry's text, name,
            event, shortcut, ticked, greyed, separator after, typing field and submenu (another Menu, a ProgInfo or
            FileInfo box, a SaveAs's save field, or a Window, Quit or DCS shown when chosen). Preview shows the menu as
            the runtime will; a Window chosen from it opens beside the window the menu was for, since a menu cannot
            hold a form.
  the rest  ProgInfo, SaveAs, FileInfo, Quit, DCS and Iconbar: a form of the class's properties, with Test (shown as
            the runtime would: the box, the save box, the icon on the bar).

Every property applies as it is changed, as it is typed: the window being edited shows it at once (the gadget remade
where it stands), and so does the menu editor's list. Typing in one property is one change to undo (it ends with a
change to anything else, or after a second without a key). A number that is not one, or an entry's name left empty,
is not applied until it is right; the form says so along its bottom.

A Res file's `include`d Templates files are part of it: their windows are listed too, marked with their file's name
("(Templates)"), and open in the same window editor; they are changed in their own file, which Save writes (and the Res
file only if it changed). Renaming such a window renames it there (the Res file's references follow); Delete is refused (it
must be deleted in the Templates file, with WinEd); Duplicate makes a copy in the Res file. An object dragged to another file brings the
objects it uses (its menu, a menu's submenus, an icon's menu and what it shows) if asked to, renamed where the other file
has the name already.

Every change, in any of a file's editors, goes into the file's one history: Undo and Redo (the file's menu, the menu
editor's buttons, F8/F9 in the window being edited), a hundred deep; undone back to as it was saved, the file is
unchanged, and its title loses its star. Ctrl-S saves (the save box for a file with none, or one that cannot be written). Save writes the file with its keys in the format's order (toolbox.dumps).
ResEd's windows are set out so as not to overlap: the first file's window at the top left, each editor beside it.
"""

import copy
import json
import os
import sys

APP = os.path.dirname(os.path.abspath(__file__))
# The window editor is WinEd's (beside this application, in the same directory of applications).
sys.path.insert(1, os.path.join(os.path.dirname(APP), "!WinEd"))
from ossys import templates, toolbox, wimp  # noqa: E402
from windowedit import History, WindowEditor, numbers  # noqa: E402

CLAIM = "res"
CLASSES = toolbox.CLASSES
NONE = "(none)"
# What a file's window offers: its toolbar, and its menu (New object leads to the classes).
TOOLBAR = [("open", "Open"), ("save", "Save"), ("saveas", "Save as...")]
MENU = [("new", "New object"), ("rename", "Rename..."), ("duplicate", "Duplicate"), ("delete", "Delete"), ("auto", "Auto-create"),
        ("open", "Open"), ("save", "Save"), ("saveas", "Save as..."), ("undo", "Undo"), ("redo", "Redo")]
KEYS = {"save": "^S", "undo": "F8", "redo": "F9"}
NEW = {
    "Window": {"class": "Window", "title": "", "layout": "absolute", "width": 320, "height": 200, "flags": {"closable": True}, "gadgets": []},
    "Menu": {"class": "Menu", "title": "", "entries": []},
    "ProgInfo": {"class": "ProgInfo", "purpose": "", "licence": "BSD-3-Clause", "version": "0.1.0"},
    "SaveAs": {"class": "SaveAs", "title": "Save as", "file": "File", "type": "txt"},
    "FileInfo": {"class": "FileInfo", "title": "About this file"},
    "Quit": {"class": "Quit", "message": "There is work that has not been saved.", "buttons": ["Discard", "Cancel", "Save"]},
    "DCS": {"class": "DCS", "message": "This document has changes that have not been saved.", "buttons": ["Discard", "Cancel", "Save"]},
    "Iconbar": {"class": "Iconbar", "auto": True, "text": "", "side": "right"},
}
# What a menu entry's submenu may be, and what choosing such an entry does (said honestly in the editor).
SUBMENUS = ("Menu", "ProgInfo", "FileInfo", "SaveAs", "Window", "Quit", "DCS")
LEADS = {"Menu": "a submenu", "ProgInfo": "its Info box leads from it", "FileInfo": "its box leads from it",
         "SaveAs": "its save box leads from it", "Window": "opens beside the window the menu was for",
         "Quit": "chosen, asks the Quit question", "DCS": "chosen, asks the question"}
# A standard object's properties: (key, kind, label, help). Kinds: field, number, option, list (comma separated),
# objects:<classes> (a popup of the file's objects of those classes), side.
FIELDS = {
    "ProgInfo": [("title", "field", "Title", "The box's title (empty: About this program)."), ("name", "field", "Name", "Empty: from !Info or the directory."),
                 ("purpose", "field", "Purpose", ""), ("author", "field", "Author", ""), ("licence", "field", "Licence", ""),
                 ("version", "field", "Version", ""), ("sprite", "field", "Sprite", "Empty: the application's (!name).")],
    "SaveAs": [("title", "field", "Title", ""), ("file", "field", "File name", "The name offered."), ("type", "field", "File type", "Its sprite is file_<type>."),
               ("sprite", "field", "Sprite", "Empty: file_<type>."), ("path", "field", "Document's path", "A name alone is saved beside it."),
               ("event", "field", "Event", "Empty: <object>.save.")],
    "FileInfo": [("title", "field", "Title", ""), ("file", "field", "File", ""), ("type", "field", "File type", ""),
                 ("size", "field", "Size", "Empty: the file's own."), ("date", "field", "Date", "Empty: the file's own."), ("modified", "option", "Modified", "")],
    "Quit": [("title", "field", "Title", "Empty: Message from <the application>."), ("message", "field", "Message", ""),
             ("buttons", "list", "Buttons", "Three, separated by commas: go on, cancel, save.")],
    "DCS": [("title", "field", "Title", "Empty: Message from <the application>."), ("message", "field", "Message", ""),
            ("buttons", "list", "Buttons", "Three, separated by commas: discard, cancel, save.")],
    "Iconbar": [("text", "field", "Text", "The name under the icon."), ("sprite", "field", "Sprite", "Empty: the application's (!name)."),
                ("side", "side", "Side", ""), ("applet", "option", "An applet (an area the program draws)", ""),
                ("width", "number", "Applet's width", ""), ("menu", "objects:Menu", "Menu", "Shown by the menu button."),
                ("show", "objects:Window ProgInfo FileInfo SaveAs Quit DCS", "Shows", "An object a click shows."),
                ("event", "field", "Event", "Empty: <object>.select.")],
}


def refs_of(body):
    """The names of the objects an object refers to: a window's or an icon's menu, what an icon shows, a menu's submenus."""
    out = [body[k] for k in ("menu", "show") if isinstance(body.get(k), str) and body.get(k)]
    out += [en["submenu"] for en in body.get("entries", []) if isinstance(en.get("submenu"), str) and en.get("submenu")]
    return out


def dangling(body, names):
    """What an object refers to that `names` lacks, as (kind, name)."""
    out = [(k, body[k]) for k in ("menu", "show") if isinstance(body.get(k), str) and body[k] and body[k] not in names]
    out += [("submenu", en["submenu"]) for en in body.get("entries", []) if isinstance(en.get("submenu"), str) and en["submenu"] and en["submenu"] not in names]
    return out


def rename_refs(body, mapping):
    """The references of an object made to the new names (`mapping`: old to new)."""
    for key in ("menu", "show"):
        if body.get(key) in mapping:
            body[key] = mapping[body[key]]
    for en in body.get("entries", []):
        if en.get("submenu") in mapping:
            en["submenu"] = mapping[en["submenu"]]


def blank():
    return {"format": toolbox.FORMAT, "version": 1, "objects": {}}


def sprite(cls):
    return "resed_" + cls.lower()


class ResDoc(History):
    """One Res file: its objects listed in a viewer, and saved as JSON."""

    def __init__(self, ed, path):
        self.ed, self.path, self.chosen = ed, path, None
        self.init_history()
        self.data, self.problem = blank(), ""
        if path and os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as f:
                    self.data = json.load(f)
                if self.data.get("format") != toolbox.FORMAT:
                    raise ValueError("it is not a Res file")
                self.data.setdefault("objects", {})
            except (OSError, ValueError) as e:
                self.problem, self.data = f"Could not read {path}: {e}", blank()
        # The Templates files it includes: {"inc": the name written in the file, "path", "data", "saved": as last read or written}.
        self.tfiles = []
        for inc in self.data.get("include", []) if path else []:
            full = os.path.join(os.path.dirname(path), inc)
            try:
                with open(full, encoding="utf-8") as f:
                    tdata = json.load(f)
                if tdata.get("format") != templates.FORMAT:
                    raise ValueError("it is not a Templates file")
                tdata.setdefault("windows", {})
                self.tfiles.append({"inc": inc, "path": full, "data": tdata, "saved": copy.deepcopy(tdata)})
            except (OSError, ValueError) as e:
                self.problem += f"{' ' if self.problem else ''}Could not read {full}, included by {path}: {e}"
        self.saved_res = copy.deepcopy(self.data)
        self.window = wimp.create_icons(self.title())
        self.id = self.window.id()
        self.window.set_ask_close(True)
        wimp.set_toolbar(self.window, [{"kind": "button", "name": n, "label": t} for n, t in TOOLBAR])
        self.show()

    @property
    def objects(self):
        return self.data["objects"]

    @property
    def windows(self):
        # (The window editor changes these bodies in place: they are the files' own.)
        return {**{n: b for n, b in self.objects.items() if b.get("class") == "Window"}, **self.included()}

    def included(self):
        """The windows of the included Templates files by name (those an object of the Res file does not shadow, as the runtime has it)."""
        return {n: b for t in self.tfiles for n, b in t["data"]["windows"].items() if n not in self.objects}

    def names(self):
        """Every object listed: the Res file's own, then the included windows."""
        return list(self.objects) + list(self.included())

    def body(self, name):
        """An object as the runtime has it (an included window is a Window object)."""
        if name in self.objects:
            return self.objects[name]
        b = self.included().get(name)
        return {"class": "Window", **b} if b is not None else None

    def tfile_of(self, name):
        return next((t for t in self.tfiles if name not in self.objects and name in t["data"]["windows"]), None)

    # What a state of the file is: the Res file and each Templates file's data, one history for them all.
    def snap(self):
        return copy.deepcopy((self.data, [t["data"] for t in self.tfiles]))

    def same(self, snap):
        return snap == (self.data, [t["data"] for t in self.tfiles])

    def put(self, snap):
        include = self.data.get("include")
        self.data = snap[0]
        if include is None:
            self.data.pop("include", None)
        else:
            self.data["include"] = include
        for t, d in zip(self.tfiles, snap[1]):
            t["data"] = d

    def of(self, *classes):
        return [n for n in self.names() if self.body(n).get("class") in classes]

    def menus(self):
        return self.of("Menu")

    def title(self):
        # (Unsaved changes: a star at the front.)
        return f"{'* ' if self.modified else ''}ResEd: {self.path or '<untitled>'}"

    def restored(self):
        if self.chosen not in self.names():
            self.chosen = None
        self.show()
        self.ed.refresh_editors(self)

    def show(self):
        items = [{"name": n, "sprite": sprite(b.get("class", "")), "data": f"resed:{self.id}:{n}",
                  "detail": f"{b.get('class', '?')}{', auto' if b.get('auto') else ''}", "x": 0, "y": 0} for n, b in self.objects.items()]
        items += [{"name": n, "sprite": sprite("Window"), "data": f"resed:{self.id}:{n}",
                   "detail": f"Window ({os.path.basename(self.tfile_of(n)['path'])})", "x": 0, "y": 0} for n in self.included()]
        self.window.set_items(items)
        if self.problem:
            self.ed.say(self.problem)
            self.problem = ""

    def unique(self, base, also=()):
        taken = set(self.names()) | set(also)
        name, n = base, 2
        while name in taken:
            name, n = f"{base}{n}", n + 1
        return name

    def save(self, path=None):
        """Writes what changed: each included Templates file that has, and the Res file if it has (or is going elsewhere)."""
        path = path or self.path
        if not path:
            return self.save_as()
        path = os.path.abspath(path)
        moved = path != self.path
        if moved and self.path and self.data.get("include"):
            # (Elsewhere, the Templates files are still where they were: the names written in the file say so.)
            self.data["include"] = [os.path.relpath(t["path"], os.path.dirname(path)) for t in self.tfiles] \
                + self.data["include"][len(self.tfiles):]
        try:
            for t in self.tfiles:
                if t["data"] != t["saved"]:
                    with open(t["path"], "w", encoding="utf-8") as f:
                        f.write(templates.dumps(t["data"]))
                    t["saved"] = copy.deepcopy(t["data"])
            if moved or self.data != self.saved_res:
                with open(path, "w", encoding="utf-8") as f:
                    f.write(toolbox.dumps(self.data))
                self.saved_res = copy.deepcopy(self.data)
        except OSError as e:
            return self.ed.say(f"Could not save {e.filename or path}: {e.strerror or e}")
        self.path, self.saved = path, self.serial
        self.window.set_title(self.title())

    def save_now(self):
        """Ctrl-S: back to the file, or the save box for a file not yet saved or one that cannot be written."""
        # (A file not there, or no longer, is made.)
        if self.path and (os.access(self.path, os.W_OK) or not os.path.lexists(self.path)):
            self.save()
        else:
            self.save_as()

    def save_as(self):
        box = wimp.create_save("Save as", os.path.basename(self.path or "Res"), "file_res")
        self.ed.saves[box.id()] = (self, box)

    def act(self, what):
        name = self.chosen if self.chosen in self.names() else None
        t = self.tfile_of(name) if name else None
        if what.startswith("new:"):
            cls = what[4:]
            self.ed.ask(f"New {cls}", f"Name of the new {cls} object:", self.unique(cls.lower()), lambda n: self.new(cls, n))
        elif what == "rename" and name:
            where = f" (a window of {os.path.basename(t['path'])}: it is renamed there)" if t else ""
            self.ed.ask("Rename object", f"New name for '{name}'{where}:", name, lambda n: self.rename(name, n))
        elif what == "duplicate" and name:
            self.add(self.unique(name), copy.deepcopy(self.body(name)))
        elif what == "delete" and name and t:
            self.ed.say(f"'{name}' belongs to the Templates file {os.path.basename(t['path'])}, which the program uses; "
                        "it must be deleted there (with WinEd).")
        elif what == "delete" and name:
            self.delete(name)
        elif what == "auto" and name and t:
            self.ed.say(f"'{name}' belongs to {os.path.basename(t['path'])}; automatic creation is a setting of the Res file's own objects. "
                        "Duplicate makes a copy in the Res file.")
        elif what == "auto" and name:
            self.record()
            b = self.objects[name]
            if b.get("auto"):
                b.pop("auto")
            else:
                # (In the format's order: just after the class.)
                self.objects[name] = {"class": b["class"], "auto": True, **{k: v for k, v in b.items() if k != "class"}}
            self.changed()
            self.show()
            self.ed.refresh_editors(self)
        elif what == "open" and name:
            self.ed.open_object(self, name)
        elif what == "save":
            self.save()
        elif what == "saveas":
            self.save_as()
        elif what in ("undo", "redo"):
            self.undo(what == "redo")

    def delete(self, name):
        t = self.tfile_of(name)
        self.ed.forget(self, name)
        self.record()
        del (t["data"]["windows"] if t else self.objects)[name]
        self.chosen = None
        self.changed()
        self.show()
        self.ed.refresh_editors(self)

    def add(self, name, body):
        self.add_many({name: body})

    def add_many(self, bodies):
        """Objects made at once (one change to undo); the last is chosen."""
        self.record()
        self.objects.update(bodies)
        self.chosen = next(iter(bodies))
        self.changed()
        self.show()
        self.ed.refresh_editors(self)

    def new(self, cls, name):
        name = name.strip()
        if not name or name in self.names():
            return self.ed.say(f"There is already an object '{name}'." if name else "An object needs a name.")
        body = copy.deepcopy(NEW[cls])
        if "title" in body and not body["title"]:
            body["title"] = name
        if cls == "Iconbar":
            body["text"] = name
        self.add(name, body)
        self.ed.open_object(self, name)

    def rename(self, old, new):
        """Renames an object (an included window in its Templates file), and every reference to it (submenus, a window's or an icon's menu, what an icon shows)."""
        new = new.strip()
        if not new or new == old or new in self.names():
            return
        self.record()
        t = self.tfile_of(old)
        if t:
            t["data"]["windows"] = {(new if k == old else k): v for k, v in t["data"]["windows"].items()}
        else:
            self.data["objects"] = {(new if k == old else k): v for k, v in self.objects.items()}
        for b in [*self.objects.values(), *(w for f in self.tfiles for w in f["data"]["windows"].values())]:
            rename_refs(b, {old: new})
        self.chosen = new
        self.ed.renamed(self, old, new)
        self.changed()
        self.show()
        self.ed.refresh_editors(self)


def _form(window, body):
    """Shows a TemplateWindow's body afresh (its gadgets changed in number), the window kept where it is."""
    window.body = body
    window.placed, form = templates.controls(body)
    window.window.set_form(window.placed, form)


class MenuEditor:
    """A Menu object: its title, its entries in order (a radio each: the chosen one is edited below), and Preview."""

    def __init__(self, ed, doc, name):
        self.ed, self.doc, self.name, self.at = ed, doc, name, 0 if doc.objects[name].get("entries") else -1
        self.window = templates.TemplateWindow(name, self.body(), f"Menu {name} - ResEd", beside=doc.window)

    @property
    def obj(self):
        return self.doc.objects[self.name]

    @property
    def entries(self):
        return self.obj.setdefault("entries", [])

    def body(self):
        entries = self.entries
        self.at = min(self.at, len(entries) - 1)
        gadgets = [{"type": "field", "name": "mtitle", "text": "Menu title", "value": str(self.obj.get("title", "")),
                    "help": "The menu's title (empty: the application's name)."}]
        for i, en in enumerate(entries):
            sub = en.get("submenu")
            label = str(en.get("text", "")) or f"({en.get('name', '')})"
            label += f"  ⇒ {sub}" if sub else ""
            label += "  ✓" if en.get("ticked") else ""
            gadgets.append({"type": "radio", "name": f"e{i}", "text": label, "value": "on" if i == self.at else "off", "group": "entries",
                            "help": f"Entry {en.get('name', '')}: choose it to edit it below."})
            if en.get("separator"):
                gadgets.append({"type": "label", "name": f"sep{i}", "text": "――――――――――"})
        if not entries:
            gadgets.append({"type": "label", "name": "none", "text": "No entries yet: Add makes one."})
        gadgets += [{"type": "button", "name": "add", "text": "Add", "help": "A new entry after the chosen one."},
                    {"type": "button", "name": "delete", "text": "Delete", "join": True},
                    {"type": "button", "name": "up", "text": "Up", "join": True},
                    {"type": "button", "name": "down", "text": "Down", "join": True},
                    {"type": "button", "name": "preview", "text": "Preview", "join": True, "help": "Shows the menu as the program will."}]
        en = entries[self.at] if self.at >= 0 else {}
        subs = [n for n in self.doc.of(*SUBMENUS) if n != self.name]
        sub = en.get("submenu")
        gadgets += [
            {"type": "field", "name": "text", "text": "Text", "value": str(en.get("text", ""))},
            {"type": "field", "name": "name", "text": "Name", "value": str(en.get("name", "")), "help": "What the program knows it by.", "join": True},
            {"type": "field", "name": "event", "text": "Event", "value": str(en.get("event", "")), "help": "Empty: <menu>.<entry>.chosen."},
            {"type": "field", "name": "keys", "text": "Shortcut", "value": str(en.get("keys", "")), "help": "Shown beside it, such as F3 or ^S.", "join": True},
            {"type": "option", "name": "ticked", "text": "Ticked", "value": "on" if en.get("ticked") else "off"},
            {"type": "option", "name": "greyed", "text": "Greyed", "value": "on" if en.get("greyed") else "off", "join": True},
            {"type": "option", "name": "separator", "text": "Separator after", "value": "on" if en.get("separator") else "off", "join": True},
            {"type": "option", "name": "typing", "text": "A typing field", "value": "on" if en.get("field") is not None else "off"},
            {"type": "field", "name": "field", "text": "Starting with", "value": str(en.get("field") or ""), "join": True},
            {"type": "popup", "name": "submenu", "text": "Submenu", "options": [NONE] + subs, "value": sub if sub in subs else NONE,
             "help": "Another Menu, an Info box, a SaveAs's save field, or a Window, Quit or DCS shown when chosen."},
            {"type": "display", "name": "leads", "text": "", "join": True,
             "help": "What choosing it does. A Window is opened by its entry, not shown as a submenu: a menu cannot hold a form.", "value": LEADS.get((self.doc.body(sub) or {}).get("class"), "") if sub else ""},
            {"type": "button", "name": "undo", "text": "Undo"},
            {"type": "button", "name": "redo", "text": "Redo", "join": True}]
        return {"title": f"Menu {self.name}", "layout": "auto", "flags": {"closable": True}, "gadgets": gadgets}

    def refresh(self):
        self.window.set_title(f"Menu {self.name} - ResEd")
        _form(self.window, self.body())

    def change(self, do):
        self.doc.record()
        do()
        self.doc.changed()
        self.doc.show()
        self.refresh()

    def apply(self, key):
        """The title and the chosen entry as they stand in the form, applied as they are changed (`key`: the one changed).
        An entry's name left empty is not applied until one is typed."""
        v = self.window.values()
        title = self.obj.get("title", "")
        en = self.entries[self.at] if self.at >= 0 else None
        new = None
        if en is not None:
            new = {"name": v["name"].strip() or en.get("name", ""), "text": v["text"]}
            for k in ("event", "keys"):
                if v[k]:
                    new[k] = v[k]
            for k in ("ticked", "greyed", "separator"):
                if v[k] == "on":
                    new[k] = True
            if v["typing"] == "on":
                new["field"] = v["field"]
            if v["submenu"] and v["submenu"] != NONE:
                new["submenu"] = v["submenu"]
            # (Entries an entry holds, a submenu made with it, are kept as they are: this editor does not show them.)
            if isinstance(en.get("entries"), list):
                new["entries"] = en["entries"]
            new = toolbox._ordered(new, toolbox.ENTRY_KEYS)
        self.window.window.set_status("An entry needs a name: it is not applied until it has one." if en is not None and not v["name"].strip() else "")
        if v["mtitle"] == title and new == en:
            return
        self.doc.record_typing(("menu", self.name, self.at, key))
        if v["mtitle"]:
            self.obj["title"] = v["mtitle"]
        else:
            self.obj.pop("title", None)
        if new is not None:
            self.entries[self.at] = new
        self.doc.changed()
        if key == "separator":
            # (A line is added or taken away in the list: the form set again.)
            self.refresh()
        elif new is not None:
            self.remake(f"e{self.at}", "leads")

    def remake(self, *names):
        """Shows these controls again where they stand (an entry's label, what its submenu does), the rest untouched."""
        body = self.body()
        self.window.body = body
        self.window.placed, _ = templates.controls(body)
        self.window.window.update_controls([c["control"] for c in self.window.placed if c["control"]["name"] in names])

    def clicked(self, what):
        n = len(self.entries)
        if what == "add":
            names = {en.get("name") for en in self.entries}
            k = n + 1
            while f"entry{k}" in names:
                k += 1
            self.at += 1
            self.change(lambda: self.entries.insert(self.at, {"name": f"entry{k}", "text": f"Entry {k}"}))
        elif what == "delete" and self.at >= 0:
            self.change(lambda: self.entries.pop(self.at))
        elif what in ("up", "down") and self.at >= 0:
            to = self.at + (-1 if what == "up" else 1)
            if 0 <= to < n:
                was = self.at

                def do():
                    es = self.entries
                    es[was], es[to] = es[to], es[was]
                self.at = to
                self.change(do)
        elif what == "preview":
            self.ed.preview(self.doc, self.name, menu=True, beside=self.window.window)
        elif what in ("undo", "redo"):
            self.doc.undo(what == "redo")

    def changed(self, name, value):
        if name.startswith("e") and name[1:].isdigit():
            if value == "on":
                self.at = int(name[1:])
                self.refresh()
        else:
            self.apply(name)

    def close(self):
        self.window.close()


class ObjectForm:
    """A standard object (ProgInfo, SaveAs, FileInfo, Quit, DCS, Iconbar): a form of its properties, applied as they are
    changed, and Test."""

    def __init__(self, ed, doc, name):
        self.ed, self.doc, self.name = ed, doc, name
        self.cls = doc.objects[name]["class"]
        self.window = templates.TemplateWindow(name, self.body(), f"{self.cls} {name} - ResEd", beside=doc.window)

    @property
    def obj(self):
        return self.doc.objects[self.name]

    def body(self):
        b, gadgets = self.obj, []
        for key, kind, label, help_ in FIELDS[self.cls]:
            value = b.get(key, "")
            g = {"type": "field", "name": key, "text": label, "value": str(value)}
            if kind == "option":
                g.update(type="option", value="on" if value in (True, "yes", "on") else "off")
            elif kind == "number":
                g.update(type="number", value=str(value or 0), options=["0", "1024"])
            elif kind == "list":
                g["value"] = ", ".join(str(x) for x in value) if isinstance(value, list) else str(value)
            elif kind == "side":
                g.update(type="popup", options=["right", "left"], value=str(value or "right"))
            elif kind.startswith("objects:"):
                choices = [NONE] + self.doc.of(*kind[8:].split())
                g.update(type="popup", options=choices, value=value if value in choices else NONE)
            if help_:
                g["help"] = help_
            gadgets.append(g)
        gadgets += [{"type": "option", "name": "auto", "text": "Made when the file is loaded", "value": "on" if b.get("auto") else "off"},
                    {"type": "button", "name": "test", "text": "Test", "help": "Shows it as the program will."}]
        return {"title": f"{self.cls} {self.name}", "layout": "auto", "flags": {"closable": True}, "gadgets": gadgets}

    def refresh(self):
        self.window.set_title(f"{self.cls} {self.name} - ResEd")
        _form(self.window, self.body())

    def apply(self, key):
        """The properties as they stand in the form, applied as they are changed (`key`: the one changed). A number that is
        not one is left as it was until it is."""
        v = self.window.values()
        new, bad = {"class": self.cls}, []
        if v["auto"] == "on":
            new["auto"] = True
        for key, kind, _label, _help in FIELDS[self.cls]:
            value = v.get(key, "")
            if kind == "option":
                if value == "on":
                    new[key] = True
            elif kind == "number":
                n = numbers(value, None)
                if n is None and str(value).strip():
                    bad.append(_label)
                    n = self.obj.get(key)
                if n:
                    new[key] = n
            elif kind == "list":
                items = [x.strip() for x in value.split(",") if x.strip()]
                if items:
                    new[key] = items
            elif value and value != NONE:
                new[key] = int(value) if key == "size" and value.isdigit() else value
        new = toolbox._ordered(new, toolbox.OBJECT_KEYS[self.cls])
        self.window.window.set_status(f"Not a number, so not applied: {', '.join(bad)}" if bad else "")
        if new != self.obj:
            self.doc.record_typing(("object", self.name, key))
            auto = bool(self.obj.get("auto")) != bool(new.get("auto"))
            self.doc.objects[self.name] = new
            self.doc.changed()
            if auto:
                self.doc.show()

    def clicked(self, what):
        if what == "test":
            self.ed.preview(self.doc, self.name, beside=self.window.window)

    def changed(self, name, value):
        self.apply(name)

    def close(self):
        self.window.close()


class ResEd:
    def __init__(self):
        self.docs, self.boxes, self.saves, self.editors = {}, {}, {}, {}
        self.claim = wimp.claim_files([CLAIM])
        self.editor = WindowEditor(self, res=True)
        self.tb, self.menu_kind = None, None

    # -- Small dialogues --

    def say(self, message):
        box = wimp.create_box("Message from ResEd", message, None, ["OK"])
        self.boxes[box.id()] = None

    def ask(self, title, message, start, done):
        box = wimp.create_box(title, message, start, ["Cancel", "OK"])
        self.boxes[box.id()] = lambda index, text: done(text) if index == 1 else None

    def confirm(self, title, message, ok, done):
        box = wimp.create_box(title, message, None, ["Cancel", ok])
        self.boxes[box.id()] = lambda index, text: done() if index == 1 else None

    # -- Files and their editors --

    def open_file(self, path):
        doc = ResDoc(self, os.path.abspath(path) if path else "")
        if not self.docs:
            # The first file's window at the top left, leaving the room to its right for the editors.
            doc.window.set_position(8, 8)
        self.docs[doc.id] = doc
        if doc.names():
            doc.chosen = doc.names()[0]
        return doc

    def open_object(self, doc, name):
        cls = doc.body(name).get("class")
        if cls == "Window":
            return self.editor.edit(doc, name)
        ed = self.editors.get((doc.id, name))
        if ed is not None:
            getattr(ed.window.window, "raise")()  # ("raise" is a word Python keeps)
            return
        self.editors[(doc.id, name)] = (MenuEditor if cls == "Menu" else ObjectForm)(self, doc, name)

    def forget(self, doc, name):
        """An object deleted: its editor closes."""
        self.editor.deleted(doc, name)
        ed = self.editors.pop((doc.id, name), None)
        if ed:
            ed.close()

    def renamed(self, doc, old, new):
        self.editor.renamed(doc, old, new)
        ed = self.editors.pop((doc.id, old), None)
        if ed:
            ed.name = new
            self.editors[(doc.id, new)] = ed

    def refresh_editors(self, doc):
        """After Undo, Redo or a rename: each of the file's editors shows its object as it now is, or closes if it has gone."""
        for key, ed in list(self.editors.items()):
            if ed.doc is not doc:
                continue
            if ed.doc.objects.get(ed.name, {}).get("class") != getattr(ed, "cls", "Menu"):
                del self.editors[key]
                ed.close()
            else:
                ed.refresh()
        if self.editor.is_editing(doc):
            self.editor.show_properties()

    def editor_of(self, window):
        return next((ed for ed in self.editors.values() if ed.window is window), None)

    # -- Test and Preview: the objects as the runtime shows them --

    def preview(self, doc, name, menu=False, beside=None):
        self.end_preview()
        # (The included windows as they stand, unsaved changes too: they are objects here, the include itself left out.)
        data = {"format": toolbox.FORMAT, "version": 1,
                "objects": {n: {k: v for k, v in doc.body(n).items() if k != "auto"} for n in doc.names()}}
        try:
            self.tb = toolbox.Toolbox(copy.deepcopy(data), os.path.dirname(doc.path or "/home/x"))
        except (ValueError, KeyError, OSError) as e:
            return self.say(f"It cannot be shown: {e}")
        if menu:
            self.menu_kind = ("preview", None)
            return self.tb.show_menu(name, beside)
        cls = doc.body(name)["class"]
        if cls == "Iconbar":
            return self.tb.create(name)
        self.tb.show(name, beside=beside if cls in ("Window", "ProgInfo", "FileInfo") else None)

    def end_preview(self):
        if self.tb:
            for n in list(self.tb.shown) + list(self.tb.icons) + [n for n, _ in self.tb.saves.values()]:
                self.tb.hide(n)
        self.tb = None

    def preview_event(self, e):
        """An event of what Test or Preview showed (True), or not (False)."""
        tb, kind, target = self.tb, e["kind"], e["target"]
        if tb is None:
            return False
        if kind == "menu-choice":
            if self.menu_kind != ("preview", None):
                return False
            self.menu_kind = None
        elif not (target in tb.made or target in tb.saves or target in tb.boxes or target in tb.icon_ids):
            return False
        ev = tb.event(e)
        if ev is not None and ev.name:
            self.say(f"The program hears the event '{ev.name}'{f' with {ev.value!r}' if ev.value else ''}.")
        return True

    # -- Events --

    def doc_menu(self, doc):
        """The file's menu: New object leads to the classes."""
        entries, self.menu_actions = [], []
        name = doc.chosen if doc.chosen in doc.names() else None
        for n, t in MENU:
            at = len(entries)
            ticked = n == "auto" and bool(name and doc.body(name).get("auto"))
            greyed = (n in ("rename", "duplicate", "delete", "auto", "open") and not name) or (n == "undo" and not doc.undos) \
                or (n == "redo" and not doc.redos)
            entries.append({"text": t, "keys": KEYS.get(n, ""), "separator": n in ("auto", "saveas"), "ticked": ticked, "disabled": greyed})
            self.menu_actions.append(None if n == "new" else n)
            if n == "new":
                for cls in CLASSES:
                    entries.append({"text": cls, "parent": at})
                    self.menu_actions.append("new:" + cls)
        self.menu_kind = ("doc", doc.id)
        wimp.show_menu("ResEd", entries)

    def dropped(self, doc, e):
        """Objects dragged from another file's window are copied in, with the objects they use if asked; a Res file dragged from a viewer is opened."""
        wanted, src = [], None
        for line in e["text"].split("\n"):
            if line.startswith("resed:"):
                _, source, name = line.split(":", 2)
                s = self.docs.get(int(source))
                if s is not None and s is not doc and name in s.names() and (src is None or s is src):
                    src = s
                    wanted.append(name)
            elif line.startswith("/"):
                self.open_file(line)
        if not wanted:
            return
        uses, todo = [], list(wanted)
        while todo:
            for r in refs_of(src.body(todo.pop(0))):
                if r in src.names() and r not in wanted and r not in uses:
                    uses.append(r)
                    todo.append(r)
        if not uses:
            return self.copy_objects(doc, src, wanted)
        n = len(uses)
        box = wimp.create_box("Copy objects", f"{', '.join(wanted)} uses {n} other object{'s' if n > 1 else ''} ({', '.join(uses)}). "
                              f"Copy the {n} object{'s' if n > 1 else ''} {'they use' if len(wanted) > 1 else 'it uses'} too?", None, ["Cancel", "Only this", "Copy all"])
        self.boxes[box.id()] = lambda index, text: self.copy_objects(doc, src, wanted + (uses if index == 2 else [])) if index in (1, 2) else None

    def copy_objects(self, doc, src, names):
        """Copies the objects, each renamed (menu to menu2) where the file has the name already, the references among them following."""
        if doc.id not in self.docs or src.id not in self.docs:
            return
        mapping = {}
        for n in names:
            if n in src.names():
                mapping[n] = doc.unique(n, mapping.values())
        bodies = {mapping[n]: copy.deepcopy(src.body(n)) for n in mapping}
        for b in bodies.values():
            rename_refs(b, {k: v for k, v in mapping.items() if k != v})
        if bodies:
            doc.add_many(bodies)
            have = doc.names()
            lost = [f"{k} '{r}' of {b.get('class', 'object').lower()} '{n}' is not in this file"
                    for n, b in bodies.items() for k, r in dangling(b, have)]
            if lost:
                self.say("Copied, but some references point nowhere: " + "; ".join(lost) + ".")

    def run(self, args):
        self.open_file(args[0] if args else "")
        while self.docs:
            e = wimp.poll()
            kind, target = e["kind"], e["target"]
            if self.preview_event(e):
                continue
            te = templates.event(e)
            if te is not None:
                if not self.editor.template_event(te):
                    ed = self.editor_of(te.window)
                    if ed is not None and te.kind == "clicked":
                        ed.clicked(te.name)
                    elif ed is not None and te.kind == "changed":
                        ed.changed(te.name, te.value)
                    elif ed is not None and te.kind == "closed":
                        self.editors = {k: v for k, v in self.editors.items() if v is not ed}
                continue
            if self.editor.wimp_event(e):
                continue
            if kind == "box-choice" and target in self.boxes:
                done = self.boxes.pop(target)
                if done:
                    done(e["index"], e["text"])
                continue
            if target in self.saves and kind in ("item-sent", "save-typed"):
                doc, box = self.saves.pop(target)
                path = e["text"] if e["text"].startswith("/") else os.path.join(os.path.dirname(doc.path or "/home/x"), e["text"])
                box.close()
                doc.save(path)
                continue
            if kind == "file-offered":
                self.open_file(e["text"])
                continue
            if kind == "menu-choice":
                what, self.menu_kind = self.menu_kind, None
                doc = self.docs.get(what[1]) if what and what[0] == "doc" else None
                if doc and 0 <= e["index"] < len(self.menu_actions) and self.menu_actions[e["index"]]:
                    doc.act(self.menu_actions[e["index"]])
                continue
            doc = self.docs.get(target)
            if doc is None:
                continue
            if kind == "form-button":
                doc.act(e["text"])
            elif kind == "item-click":
                doc.chosen = doc.names()[e["index"]] if 0 <= e["index"] < len(doc.names()) else doc.chosen
            elif kind == "item-open":
                if 0 <= e["index"] < len(doc.names()):
                    doc.chosen = doc.names()[e["index"]]
                    doc.act("open")
            elif kind == "item-drop":
                self.dropped(doc, e)
            elif kind == "window-menu":
                if 0 <= e["index"] < len(doc.names()):
                    doc.chosen = doc.names()[e["index"]]
                self.doc_menu(doc)
            elif kind == "close-request":
                if doc.modified:
                    self.ask_discard(doc)
                else:
                    self.close_doc(doc)
            elif kind == "key-press" and e["text"] == "Ctrl+s":
                doc.save_now()
            elif kind == "window-closed":
                self.close_doc(doc, closed=True)

    def ask_discard(self, doc):
        box = wimp.create_box("Message from ResEd", f"{doc.path or 'This file'} has changes that are not saved.", None, ["Cancel", "Discard", "Save"])

        def done(index, text):
            if index == 2:
                doc.save()
            if index == 1 or (index == 2 and not doc.modified):
                self.close_doc(doc)
        self.boxes[box.id()] = done

    def close_doc(self, doc, closed=False):
        self.editor.closed(doc)
        for key, ed in list(self.editors.items()):
            if ed.doc is doc:
                del self.editors[key]
                ed.close()
        self.docs.pop(doc.id, None)
        if not closed:
            doc.window.close()


if __name__ == "__main__":
    ResEd().run(sys.argv[1:])
