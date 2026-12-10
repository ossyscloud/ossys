"""The File types section's own window: what a double-click runs for each type of file.

The table is the Filer's, kept in its memory and filled from the applications' !Boot files each
time it starts: what is changed here lasts until then, and takes effect at once (the section's
buttons have nothing to store). A row is a type and the program that runs its files.

  - an application dragged from a directory viewer onto a row becomes that type's program;
    dragged anywhere else in the window, the program of the type typed in "Type";
  - the menu button on a row gives Remove.
"""

import os

import filer
from ossys import wimp

RUNS = ("!Run.py", "!Run.js", "!Run")
HINT = "Drop an application on a type to have it run those files, or type a new type first. The menu button removes."


def program_of(path):
    """What a path dropped here runs as: an application's own program, or the file itself. None for anything else."""
    path = path.rstrip("/")
    if os.path.isdir(path):
        runs = [os.path.join(path, r) for r in RUNS if os.path.exists(os.path.join(path, r))]
        return runs[0] if runs and os.path.basename(path).startswith("!") else None
    return path if os.path.isfile(path) else None


class Pane:
    """The list, in the icons window Configure made for the section."""

    def __init__(self, window):
        self.window = window
        self.id = window.id()
        self.rows = []      # (type, program)
        self.menu = None    # the type the menu that is up would remove
        wimp.set_toolbar(window, [{"kind": "field", "name": "type", "label": "Type", "value": ""},
                                  {"kind": "button", "name": "set", "label": "Close"}])
        window.set_layout("full")
        self.show()

    def close(self):
        pass

    def show(self, said=HINT):
        self.rows = filer.table("types")
        self.window.set_items([{"name": ext, "sprite": "file_" + ext, "data": "type:" + ext, "detail": program, "x": 0, "y": 0}
                               for ext, program in self.rows])
        self.window.set_status(said)

    def change(self, *words):
        try:
            filer.ask(*words)
            self.show()
        except OSError as e:
            self.show(f"Not done: {e}.")

    def dropped(self, lines, index):
        program = next((p for p in map(program_of, (l for l in lines if l.startswith("/"))) if p), None)
        ext = self.rows[index][0] if 0 <= index < len(self.rows) else dict(self.window.get_values()).get("type", "").strip().lstrip(".")
        if not program:
            self.show("That is not an application or a program.")
        elif not ext:
            self.show("Type the file type first (txt, say), or drop the application on a type listed.")
        else:
            self.change("type", ext, program)

    def handle(self, event):
        """Takes an event if it is this window's. True if it was."""
        kind = event["kind"]
        if kind == "menu-choice" and self.menu:
            ext, self.menu = self.menu, None
            if event["index"] == 0:
                self.change("untype", ext)
        elif event["target"] != self.id:
            return False
        elif kind == "item-drop":
            self.dropped(event["text"].split("\n"), event["index"])
        elif kind == "window-menu" and 0 <= event["index"] < len(self.rows):
            self.menu = self.rows[event["index"]][0]
            wimp.show_menu(f"Type '{self.menu}'", [{"text": "Remove"}])
        elif kind == "window-focus":
            self.show()
        else:
            return False
        return True
