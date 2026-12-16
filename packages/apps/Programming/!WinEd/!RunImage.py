#!/bin/python
r"""!WinEd: window templates, designed on the desktop.

A Templates file (JSON: a file called Templates, or ending .templates) holds named windows, each
a title, a layout and gadgets. A program loads it and makes a window by name (ossys.templates in
Python, ossys/templates.h in C, "ossys/templates" on QuickJS), and hears its gadgets by name.

WinEd opens a file in a window listing its windows (New, Rename, Duplicate, Delete, Open, Save,
Save as; the menu button has the same). Open shows the window being edited as a program would
see it, in edit mode: click a gadget to select it (Ctrl-click adds), drag to move, drag the corner
of the one selected to resize it, or move it with the arrow keys (Shift: resize), each to the grid.
Double-click a gadget to edit its text in place (a field's or number's initial value; Return keeps it,
Escape does not). A gadget's properties include its validation (allowed characters, most characters, least,
most, must be given, message).
Gadgets is the palette: a click adds a gadget, or drag one to where it goes in the window being edited
(to the grid, which is shown as dots; in an auto window, at the nearest place in order); Delete deletes
the selection; Window... opens the window's own properties ("Window <name> - properties": title, layout,
size, where it opens: X and Y, or empty for where the desktop chooses). Ctrl-S saves (in the file's window or the window being edited; the save box for a file with none, or one that cannot be written). Undo and Redo (F8 and F9, or
Ctrl-Z and Ctrl-Shift-Z in the window being edited; also on the file's menu) take back and put back any
change to the file, a hundred deep; undone back to as it was saved, the file is unchanged. While a gadget is
selected its properties are shown in a window titled by its name ("label1 - properties"; with several
selected, the first's). A change there shows at once in the window being edited, as it is typed (the
gadget remade where it stands; its place, the window's form set again); typing in one property is one change to
undo (it ends with a change to another, or a second without a key). A number that is not one is not applied until
it is: the properties window says so along its bottom. With nothing selected that window closes. The window's own
properties are applied the same way. A window
is "absolute" (every gadget where it is placed) or "auto" (in rows, in order, a gadget joined to the
row before or not); switching an auto window to absolute keeps the gadgets where they were shown.

WinEd's own palette and properties are windows of its own Templates file. Its windows are set out
so as not to overlap: the first file's window at the desktop's top left, the window being edited
beside it, and the palette and the properties windows beside that (the desktop picks for each the
first place beside one of them where it fits clear of the others: to the right, else below...).

The window editor itself is windowedit.py beside this program, which ResEd shares (its Window objects).
"""

import copy
import json
import os
import sys

APP = os.path.dirname(os.path.abspath(__file__))
from ossys import templates, wimp  # noqa: E402
from windowedit import History, WindowEditor  # noqa: E402

CLAIM = "templates"
# What a file's window offers, on its toolbar and its menu.
MENU = [("new", "New..."), ("rename", "Rename..."), ("duplicate", "Duplicate"), ("delete", "Delete"), ("open", "Open"),
        ("save", "Save"), ("saveas", "Save as..."), ("undo", "Undo"), ("redo", "Redo")]
KEYS = {"save": "^S", "undo": "F8", "redo": "F9"}


def blank():
    return {"format": templates.FORMAT, "version": 1, "windows": {}}


class Doc(History):
    """One Templates file: its windows listed in a viewer, and saved as JSON."""

    def __init__(self, ed, path):
        self.ed, self.path, self.chosen = ed, path, None
        # Undo and redo: states of the file (with the window being edited and its selection), newest last.
        self.init_history()
        self.data = blank()
        self.problem = ""
        if path and os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as f:
                    self.data = json.load(f)
                if self.data.get("format") != templates.FORMAT:
                    raise ValueError("it is not a templates file")
                self.data.setdefault("windows", {})
            except (OSError, ValueError) as e:
                self.problem = f"Could not read {path}: {e}"
                self.data = blank()
        self.window = wimp.create_icons(self.title())
        self.id = self.window.id()
        self.window.set_ask_close(True)
        # (Undo and Redo are on the menu, and keys in the window being edited: the toolbar stays as narrow as the window.)
        wimp.set_toolbar(self.window, [{"kind": "button", "name": n, "label": t} for n, t in MENU if n not in KEYS])
        self.show()

    @property
    def windows(self):
        return self.data["windows"]

    def menus(self):
        return None

    def title(self):
        # (Unsaved changes: a star at the front.)
        return f"{'* ' if self.modified else ''}WinEd: {self.path or '<untitled>'}"

    def restored(self):
        if self.chosen not in self.windows:
            self.chosen = None
        self.show()

    def show(self):
        self.window.set_items([{"name": n, "sprite": "window", "data": n,
                                "detail": f"{b.get('layout', 'auto')}, {len(b.get('gadgets', []))} gadgets", "x": 0, "y": 0}
                               for n, b in self.windows.items()])
        if self.problem:
            self.ed.say(self.problem)
            self.problem = ""

    def unique(self, base):
        name, n = base, 2
        while name in self.windows:
            name, n = f"{base}{n}", n + 1
        return name

    def save(self, path=None):
        path = path or self.path
        if not path:
            return self.save_as()
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.write(templates.dumps(self.data))
        except OSError as e:
            return self.ed.say(f"Could not save {path}: {e.strerror or e}")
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
        box = wimp.create_save("Save as", os.path.basename(self.path or "Templates"), "file_templates")
        self.ed.saves[box.id()] = (self, box)

    def act(self, what):
        name = self.chosen if self.chosen in self.windows else None
        if what == "new":
            self.ed.ask("New window", "Name of the new window:", self.unique("window"), lambda n: self.new(n))
        elif what == "rename" and name:
            self.ed.ask("Rename window", f"New name for '{name}':", name, lambda n: self.rename(name, n))
        elif what == "duplicate" and name:
            new = self.unique(name)
            self.record()
            self.windows[new] = copy.deepcopy(self.windows[name])
            self.changed()
            self.show()
        elif what == "delete" and name:
            self.ed.editor.deleted(self, name)
            self.record()
            del self.windows[name]
            self.chosen = None
            self.changed()
            self.show()
        elif what == "open" and name:
            self.ed.editor.edit(self, name)
        elif what == "save":
            self.save()
        elif what == "saveas":
            self.save_as()
        elif what in ("undo", "redo"):
            self.undo(what == "redo")

    def new(self, name):
        name = name.strip()
        if not name or name in self.windows:
            return self.ed.say(f"There is already a window '{name}'." if name else "A window needs a name.")
        self.record()
        self.windows[name] = {"title": name, "layout": "absolute", "width": 320, "height": 200, "flags": {"closable": True}, "gadgets": []}
        self.chosen = name
        self.changed()
        self.show()
        self.ed.editor.edit(self, name)

    def rename(self, old, new):
        new = new.strip()
        if not new or new == old or new in self.windows:
            return
        self.record()
        self.data["windows"] = {(new if k == old else k): v for k, v in self.windows.items()}
        self.ed.editor.renamed(self, old, new)
        self.chosen = new
        self.changed()
        self.show()


class WinEd:
    def __init__(self):
        self.docs, self.boxes, self.saves = {}, {}, {}
        self.claim = wimp.claim_files([CLAIM])
        self.editor = WindowEditor(self)

    # -- Small dialogues --

    def say(self, message):
        box = wimp.create_box("Message from WinEd", message, None, ["OK"])
        self.boxes[box.id()] = None

    def ask(self, title, message, start, done):
        box = wimp.create_box(title, message, start, ["Cancel", "OK"])
        self.boxes[box.id()] = lambda index, text: done(text) if index == 1 else None

    # -- Files and windows --

    def open_file(self, path):
        doc = Doc(self, os.path.abspath(path) if path else "")
        if not self.docs:
            # The first file's window at the top left, leaving the room to its right for the window being edited and its tools.
            doc.window.set_position(8, 8)
        self.docs[doc.id] = doc
        if len(doc.windows) >= 1:
            doc.chosen = next(iter(doc.windows))
        return doc

    def run(self, args):
        self.open_file(args[0] if args else "")
        while self.docs:
            e = wimp.poll()
            kind, target = e["kind"], e["target"]
            te = templates.event(e)
            if te is not None:
                self.editor.template_event(te)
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
                doc = self.docs.get(getattr(self, "menu_for", 0))
                if doc and 0 <= e["index"] < len(MENU):
                    doc.act(MENU[e["index"]][0])
                continue
            doc = self.docs.get(target)
            if doc is None:
                continue
            if kind == "form-button":
                doc.act(e["text"])
            elif kind == "item-click":
                doc.chosen = list(doc.windows)[e["index"]] if 0 <= e["index"] < len(doc.windows) else doc.chosen
            elif kind == "item-open":
                if 0 <= e["index"] < len(doc.windows):
                    doc.chosen = list(doc.windows)[e["index"]]
                    doc.act("open")
            elif kind == "window-menu":
                if 0 <= e["index"] < len(doc.windows):
                    doc.chosen = list(doc.windows)[e["index"]]
                self.menu_for = doc.id
                wimp.show_menu("WinEd", [{"text": t, "keys": KEYS.get(n, ""), "separator": n == "saveas",
                                          "disabled": (n == "undo" and not doc.undos) or (n == "redo" and not doc.redos)} for n, t in MENU])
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
        box = wimp.create_box("Message from WinEd", f"{doc.path or 'This file'} has changes that are not saved.", None, ["Cancel", "Discard", "Save"])

        def done(index, text):
            if index == 2:
                doc.save()
            if index == 1 or (index == 2 and not doc.modified):
                self.close_doc(doc)
        self.boxes[box.id()] = done

    def close_doc(self, doc, closed=False):
        self.editor.closed(doc)
        self.docs.pop(doc.id, None)
        if not closed:
            doc.window.close()


if __name__ == "__main__":
    WinEd().run(sys.argv[1:])
