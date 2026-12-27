#!/bin/python
"""!Notebook: opens, runs and saves Jupyter notebooks (.ipynb) with the built-in Python.

    /apps/Programming/!Notebook/!Run [notebook.ipynb ...]     (or a double-click on a notebook in the Filer)

A notebook is a window of its own: its cells down the page, each code cell followed by what it
last printed, returned or drew. Beside a cell's number are Run and Edit, and the menu button on
them has the cell's menu (insert, move, delete, clear). Edit opens the cell in the notebook's editor, a text window
with Run (F5), Run and next (Shift-F5), Complete (F2), the cells before and after, and the
cell's kind (code, text in Markdown, raw). The notebook's own bar has Run all, Interrupt,
Restart and Save (F3 or Ctrl-S).

Opening a notebook runs nothing and starts no kernel: its saved outputs are shown as they are
in the file, through nblib's escaping (text escaped, HTML rebuilt from an allow-list, pictures
only those the file itself carries). A cell runs when the user runs it, in a kernel that is the
user's own Python (kernel.py: IPython in /bin/python), started at the first run in the
notebook's directory, one to a notebook, ended with its window. It reads and writes what the
user may, as a Python in the Terminal does.

One process has every open notebook; it ends when the last is closed. nblib.py holds the
format, the escaping and the kernel's messages; this file the windows.
"""

import os
import sys
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import nblib  # noqa: E402
from ossys import wimp  # noqa: E402

PAGE = "/apps/Docs/Notebook.html"
HELP = ("This is a notebook. Run beside a cell runs it with Python; Edit opens it in the editor; the menu button on Run or Edit "
        "has a menu to insert, move and delete cells. The menu button elsewhere has Save, Run all, Restart and Help.")
EDITOR_HELP = "This is the notebook's editor: the cell being edited. F5 runs it, Shift-F5 runs it and moves to the next, F2 completes the name at the caret."
KINDS = {"Code": "code", "Text": "markdown", "Raw": "raw"}
EVERY = 0.25            # the page is brought up to date at most this often while a cell runs


class Book:
    """One notebook: its window, its editor and its kernel."""

    def __init__(self, app, path, nb):
        self.app, self.path, self.nb = app, path, nb
        self.keys = list(range(1, len(nb["cells"]) + 1))        # the application's own number for each cell
        self.next_key = len(self.keys) + 1
        self.links = nblib.Links()
        self.modified = False
        self.kernel, self.state, self.banner = None, "none", ""
        self.running, self.request, self.queue, self.recent = None, None, [], []
        self.run_state = {}
        self.editor, self.editing, self.completing = None, None, None
        self.stale, self.shown_at, self.at = False, 0.0, None
        self.deleted, self.asking, self.box_then = [], None, None
        self.window = wimp.create_document(self.title())
        self.id = self.window.id()
        self.window.set_style("sans-serif", 14, False)
        self.window.set_ask_close(True)
        self.window.set_help(HELP)
        self.window.set_data(path or "")
        # (Placed, so that the editor can be put where it leaves the notebook's bar and its cells' numbers in sight.)
        self.place = (16 + 24 * (app.opened % 8), 30 + 24 * (app.opened % 8))
        app.opened += 1
        self.window.set_position(*self.place)
        app.windows[self.id] = self
        self.bar()
        self.status()
        self.show()

    # ---- the window ----

    def name(self):
        return os.path.basename(self.path) if self.path else "Untitled.ipynb"

    def title(self):
        return f"{self.name()}{' *' if self.modified else ''}"

    def touch(self):
        """The notebook differs from its file."""
        if not self.modified:
            self.modified = True
            self.window.set_title(self.title())

    def bar(self):
        busy = self.running is not None
        wimp.set_toolbar(self.window, [
            {"kind": "button", "name": "run-all", "label": "Run all"},
            {"kind": "button", "name": "interrupt", "label": "Interrupt", "value": "" if busy else "disabled"},
            {"kind": "button", "name": "restart", "label": "Restart", "value": "" if self.kernel else "disabled"},
            {"kind": "button", "name": "save", "label": "Save"}])

    def status(self, text=None):
        if text is None:
            text = {"none": "Python is not started: it starts when a cell is first run.", "starting": "Starting Python...",
                    "idle": f"{self.banner}: idle.", "busy": f"{self.banner}: running..."}.get(self.state, self.state)
        self.window.set_status(text)

    def cell(self, key):
        return self.nb["cells"][self.keys.index(key)] if key in self.keys else None

    def show(self, at=None):
        """Shows the notebook as it now is, where it was scrolled to (or at a cell: `at` is its key)."""
        where = f"#c{at}" if at is not None else str(self.window.scroll_position()) if self.shown_at else ""
        page = nblib.render(self.nb, self.keys, self.links, selected=self.editing, running=self.running, queued=self.queue, recent=self.recent)
        self.window.set_document(page, nblib.BASE, where)
        self.stale, self.shown_at = False, time.monotonic()

    def later(self):
        self.stale = True

    def say(self, message):
        self.app.box(wimp.create_box("Message from Notebook", message, None, ["OK"]), None)

    # ---- cells ----

    def pull(self):
        """Takes what the editor holds into its cell."""
        cell = self.cell(self.editing) if self.editor else None
        if cell is None:
            return
        try:
            text = self.editor.get_text()
        except Exception:  # noqa: BLE001 (the editor has gone: the cell is as it was last taken)
            return
        if text != nblib.text_of(cell["source"]):
            cell["source"] = nblib.lines_of(text)
            self.touch()
            self.later()

    def edit(self, key, show=True, at=False):
        """Opens a cell in the editor (made at the first). With `at` the notebook's window is brought to the cell."""
        cell = self.cell(key)
        if cell is None:
            return
        self.pull()
        if self.editor is None:
            self.editor = wimp.create_text("Cell")
            self.editor.set_ask_close(True)
            self.editor.set_help(EDITOR_HELP)
            self.editor.set_position(self.place[0] + 400, self.place[1] + 210)
            self.app.windows[self.editor.id()] = self
        self.editing = key
        kind = cell["cell_type"]
        self.editor.set_title(f"Cell {self.keys.index(key) + 1} of {len(self.keys)} — {self.name()}")
        self.editor.set_text_view(kind == "code", {"code": "python", "markdown": "markdown"}.get(kind, ""))
        self.editor.set_text(nblib.text_of(cell["source"]))
        self.editor_bar()
        getattr(self.editor, "raise")()
        self.editor.focus()
        if show:
            self.show(at=key if at else None)

    def editor_bar(self):
        cell = self.cell(self.editing)
        if cell is None or self.editor is None:
            return
        kind = next(name for name, value in KINDS.items() if value == cell["cell_type"])
        at = self.keys.index(self.editing)
        wimp.set_toolbar(self.editor, [
            {"kind": "button", "name": "run", "label": "Run"},
            {"kind": "button", "name": "run-next", "label": "Run and next"},
            {"kind": "button", "name": "previous", "label": "Previous", "value": "" if at > 0 else "disabled"},
            {"kind": "button", "name": "next", "label": "Next", "value": "" if at + 1 < len(self.keys) else "disabled"},
            {"kind": "choice", "name": "kind", "label": "", "value": kind, "options": list(KINDS)}])

    def close_editor(self):
        if self.editor is not None:
            self.pull()
            self.app.windows.pop(self.editor.id(), None)
            self.editor.close()
            self.editor, self.editing = None, None
            self.show()

    def add(self, kind, at, source=""):
        """A new cell at place `at` (an index), opened in the editor. Returns its key."""
        self.pull()
        key, self.next_key = self.next_key, self.next_key + 1
        self.nb["cells"].insert(at, nblib.new_cell(kind, source, nblib.has_ids(self.nb)))
        self.keys.insert(at, key)
        self.touch()
        self.edit(key, show=False)
        self.show(at=key)
        return key

    def move(self, key, by):
        at = self.keys.index(key)
        to = at + by
        if 0 <= to < len(self.keys):
            cells = self.nb["cells"]
            cells[at], cells[to] = cells[to], cells[at]
            self.keys[at], self.keys[to] = self.keys[to], self.keys[at]
            self.touch()
            self.editor_bar()
            self.show()

    def delete(self, key):
        if key == self.running or key in self.queue:
            return self.say("That cell is running or waiting to run: interrupt it first.")
        at = self.keys.index(key)
        if key == self.editing:
            self.editing = None
            if self.editor is not None:
                self.app.windows.pop(self.editor.id(), None)
                self.editor.close()
                self.editor = None
        self.deleted.append((at, self.nb["cells"].pop(at)))
        self.keys.pop(at)
        self.touch()
        self.editor_bar()
        self.show()

    def undelete(self):
        if self.deleted:
            at, cell = self.deleted.pop()
            at = min(at, len(self.keys))
            self.nb["cells"].insert(at, cell)
            self.keys.insert(at, self.next_key)
            self.next_key += 1
            self.touch()
            self.show(at=self.keys[at])

    def become(self, key, kind):
        """Changes a cell's kind, keeping its source."""
        cell = self.cell(key)
        if cell is None or cell["cell_type"] == kind or key == self.running or key in self.queue:
            return
        cell["cell_type"] = kind
        cell.pop("outputs", None)
        cell.pop("execution_count", None)
        if kind == "code":
            cell.update(outputs=[], execution_count=None)
        self.touch()
        if key == self.editing and self.editor is not None:
            self.editor.set_text_view(kind == "code", {"code": "python", "markdown": "markdown"}.get(kind, ""))
        self.show()

    def clear(self, keys):
        for key in keys:
            cell = self.cell(key)
            if cell and cell["cell_type"] == "code" and key != self.running and (cell["outputs"] or cell["execution_count"] is not None):
                cell["outputs"], cell["execution_count"] = [], None
                self.touch()
        self.show()

    def cell_menu(self, key):
        cell = self.cell(key)
        if cell is None:
            return
        at = self.keys.index(key)
        entries = [("Run", lambda: self.run(key)), ("Edit", lambda: self.edit(key)),
                   ("Insert code above", lambda: self.add("code", self.keys.index(key))),
                   ("Insert code below", lambda: self.add("code", self.keys.index(key) + 1)),
                   ("Insert text below", lambda: self.add("markdown", self.keys.index(key) + 1)),
                   ("Move up", (lambda: self.move(key, -1)) if at > 0 else None),
                   ("Move down", (lambda: self.move(key, 1)) if at + 1 < len(self.keys) else None)]
        if cell["cell_type"] == "code":
            entries.append(("Clear output", lambda: self.clear([key])))
        entries.append(("Delete", (lambda: self.delete(key)) if len(self.keys) > 1 else None))
        self.app.popup(f"Cell {at + 1}", entries)

    def menu(self, link=""):
        """The menu button: on a cell's Run or Edit, the cell's menu; anywhere else, the notebook's."""
        found = nblib.link_of(link) if link else None
        if found and found[0] in ("run", "edit") and found[1] in self.keys:
            return self.cell_menu(found[1])
        self.app.popup("Notebook", [
            ("Save", self.save), ("Save as...", self.save_as),
            ("Run all", self.run_all), ("Interrupt", self.interrupt if self.running is not None else None),
            ("Restart Python", self.restart if self.kernel else None),
            ("Restart and run all", lambda: self.restart(then_all=True)),
            ("Clear all outputs", lambda: self.clear(list(self.keys))),
            ("Undo delete", self.undelete if self.deleted else None),
            ("Help", self.app.help)])

    # ---- running ----

    def run(self, key, advance=False, at=False):
        """Runs a cell (a text cell is only shown as it now reads). With `advance` the editor moves to the next cell;
        with `at` the notebook's window is brought to the cell that ran."""
        self.pull()
        cell = self.cell(key)
        if cell is None:
            return
        if cell["cell_type"] == "code" and key != self.running and key not in self.queue and nblib.text_of(cell["source"]).strip():
            self.queue.append(key)
        if advance:
            at = self.keys.index(key) + 1
            if at < len(self.keys):
                self.edit(self.keys[at], show=False)
            else:
                self.add("code", at)
        self.kick()
        self.show(at=key if at else None)

    def run_all(self):
        self.pull()
        for key, cell in zip(self.keys, self.nb["cells"]):
            if cell["cell_type"] == "code" and key != self.running and key not in self.queue and nblib.text_of(cell["source"]).strip():
                self.queue.append(key)
        self.kick()
        self.show()

    def kick(self):
        """Starts the next waiting cell, and the kernel first if there is none."""
        if self.running is not None or not self.queue:
            return
        if self.kernel is None:
            try:
                self.kernel = nblib.Kernel(os.path.dirname(self.path) if self.path else os.environ.get("HOME") or "/home")
            except OSError as e:
                self.queue.clear()
                return self.say(f"Python could not be started: {e.strerror or e}.")
            self.state, self.run_state = "starting", {}
            self.status()
        key = self.queue.pop(0)
        cell = self.cell(key)
        if cell is None:
            return self.kick()
        cell["outputs"], cell["execution_count"] = [], None
        self.touch()
        self.running = key
        self.recent = [key] + [k for k in self.recent if k != key][:40]
        self.run_state.pop("clear", None)
        self.request = self.kernel.execute(nblib.text_of(cell["source"]))
        self.bar()

    def interrupt(self):
        self.queue.clear()
        if self.kernel is not None and self.running is not None:
            self.kernel.interrupt()
        self.later()

    def stop_kernel(self):
        if self.kernel is not None:
            self.kernel.stop()
        self.kernel, self.state, self.running, self.request, self.completing = None, "none", None, None, None
        self.queue.clear()
        self.run_state = {}

    def restart(self, then_all=False):
        self.stop_kernel()
        self.bar()
        self.status()
        if then_all:
            self.clear(list(self.keys))
            self.run_all()
        else:
            self.show()

    def pump(self):
        """Takes what the kernel has said since last asked. True if it said anything."""
        if self.kernel is None:
            return False
        kernel, any_ = self.kernel, False
        while self.kernel is kernel and (m := kernel.get(0)) is not None:
            any_ = True
            kind, content = m["msg_type"], m["content"]
            cell = self.cell(self.running) if self.running is not None else None
            if kind == "dead":
                code = content.get("code")
                if cell is not None:
                    nblib.add_output(cell, "error", {"ename": "KernelDied", "evalue": "", "traceback": [f"Python stopped while this cell ran (it ended with {code})."]}, self.run_state)
                self.stop_kernel()
                self.bar()
                self.status("Python has stopped: it starts again when a cell is next run." if cell is None and self.banner else
                            f"Python stopped (it ended with {code}). It starts again when a cell is next run.")
                self.show()
            elif kind == "status":
                if content.get("execution_state") in ("idle", "busy", "starting"):
                    self.state = content["execution_state"]
                    self.status()
            elif kind == "kernel_info_reply":
                self.banner = str(content.get("banner", "Python"))
                if isinstance(content.get("language_info"), dict):
                    self.nb["metadata"]["language_info"] = content["language_info"]
            elif kind == "complete_reply":
                self.completed(m.get("parent"), content)
            elif kind == "input_request":
                self.ask(content)
            elif kind == "execute_reply" and m.get("parent") == self.request:
                if cell is not None:
                    cell["execution_count"] = content.get("execution_count")
                self.running, self.request = None, None
                if content.get("status") != "ok":
                    self.queue.clear()      # (as Jupyter: an error stops the cells that were to follow)
                self.kick()
                self.bar()
                self.show()
            elif cell is not None and m.get("parent") in (self.request, None):
                if kind == "execute_input":
                    cell["execution_count"] = content.get("execution_count")
                if nblib.add_output(cell, kind, content, self.run_state):
                    self.later()
        return any_

    def ask(self, content):
        """A cell called input(): a box asks, and its answer goes back."""
        kernel = self.kernel

        def answer(index, text):
            if self.kernel is kernel:
                kernel.send("input_reply", {"value": text})
        prompt = nblib.plain(str(content.get("prompt", ""))) or "The cell asks for a line of input."
        self.app.box(wimp.create_box("Input", prompt[:400], "", ["OK"]), answer, closed=lambda: answer(0, ""))

    # ---- completion ----

    def complete(self):
        """Completes the name at the editor's caret from what Python knows (the kernel must be started and idle)."""
        if self.editor is None:
            return
        if self.kernel is None or self.running is not None or self.state != "idle":
            return self.editor.set_status("Completion asks Python, which is busy." if self.kernel else "Completion asks Python: run a cell first to start it.")
        text = self.editor.get_text()
        start, end = self.editor.get_selection()
        self.completing = (self.kernel.send("complete_request", {"code": text, "cursor_pos": end}), text)

    def completed(self, parent, content):
        if self.editor is None or not self.completing or self.completing[0] != parent:
            return
        text, self.completing = self.completing[1], None
        matches = [m for m in content.get("matches") or [] if isinstance(m, str)]
        start, end = content.get("cursor_start"), content.get("cursor_end")
        if not matches or not isinstance(start, int) or not isinstance(end, int) or not 0 <= start <= end <= len(text):
            return self.editor.set_status("Python knows no completion here.")
        self.editor.set_status("")

        def put(match):
            if self.editor is not None and self.editor.get_text() == text:
                self.editor.select(start, end)
                self.editor.insert(match)
        if len(matches) == 1:
            return put(matches[0])
        self.app.popup("Complete", [(nblib.plain(m)[:60], (lambda m=m: put(m))) for m in matches[:40]])

    # ---- saving ----

    def save(self, then=None):
        self.pull()
        if not self.path:
            return self.save_as(then)
        try:
            nblib.write(self.path, self.nb)
        except OSError as e:
            return self.say(f"Could not save '{self.path}': {e.strerror or e}.")
        self.modified = False
        self.window.set_title(self.title())
        self.window.set_data(self.path)
        self.status(f"Saved {self.path}.")
        if then:
            then()

    def save_as(self, then=None):
        self.pull()

        def write(path):
            if not path.lower().endswith(".ipynb"):
                path += ".ipynb"
            self.path = path
            self.save(then)
            if self.editing is not None and self.editor is not None:
                self.editor.set_title(f"Cell {self.keys.index(self.editing) + 1} of {len(self.keys)} — {self.name()}")
        self.app.save_box(self.name(), write)

    # ---- events ----

    def button(self, target, name):
        if target == self.id:
            {"run-all": self.run_all, "interrupt": self.interrupt, "restart": self.restart, "save": self.save}.get(name, lambda: None)()
        elif self.editing is not None:
            at = self.keys.index(self.editing)
            if name in ("run", "run-next"):
                self.run(self.editing, advance=name == "run-next", at=True)
            elif name == "previous" and at > 0:
                self.edit(self.keys[at - 1], at=True)
            elif name == "next" and at + 1 < len(self.keys):
                self.edit(self.keys[at + 1], at=True)

    def changed(self, target, name):
        if self.editor is not None and target == self.editor.id() and name == "kind" and self.editing is not None:
            self.pull()
            self.become(self.editing, KINDS.get(dict(self.editor.get_values()).get("kind"), "code"))

    def key(self, target, key):
        if key in ("F3", "Ctrl+s"):
            self.save()
        elif target != self.id and self.editing is not None:
            if key in ("F5", "Shift+F5"):
                self.run(self.editing, advance=key == "Shift+F5", at=True)
            elif key == "F2":
                self.complete()

    def link(self, text):
        found = nblib.link_of(text)
        if not found:
            return
        action, n = found
        if action == "url":
            url = self.links.url(n)
            if url:
                try:
                    wimp.open_url(url)
                except Exception:  # noqa: BLE001 (not an address the desktop opens)
                    pass
        elif action == "add-code":
            self.add("code", len(self.keys))
        elif action == "add-text":
            self.add("markdown", len(self.keys))
        elif n in self.keys:
            {"run": self.run, "edit": self.edit}[action](n)

    def text_changed(self, target):
        # (Only noted: the text is taken when the cell is run, left, saved or closed. Reading it here would have the
        # Wimp tell of every key, and the notebook's page made again as the user types.)
        if self.editor is not None and target == self.editor.id():
            self.touch()

    def close_asked(self, target):
        if target != self.id:
            return self.close_editor()
        self.pull()
        if not self.modified:
            return self.close()
        if self.asking is not None:
            return

        def answer(index, _text):
            self.asking = None
            if index == 0:
                self.save(then=self.close)
            elif index == 1:
                self.close()
        self.asking = wimp.create_box("Notebook", f"'{self.name()}' has changes that are not saved.", None, ["Save", "Discard", "Cancel"])
        self.app.box(self.asking, answer, closed=lambda: setattr(self, "asking", None))

    def close(self):
        self.stop_kernel()
        for window in (self.editor, self.window):
            if window is not None:
                self.app.windows.pop(window.id(), None)
                window.close()
        self.editor = None
        if self in self.app.books:
            self.app.books.remove(self)


class Notebook:
    def __init__(self):
        self.windows, self.books, self.boxes, self.saves, self.menu, self.opened = {}, [], {}, {}, [], 0
        self.claim = wimp.claim_files(["ipynb"])

    def open(self, path):
        """Opens a notebook (or brings its window forward if it is open); with no path, a new one."""
        if path:
            path = os.path.abspath(path)
            for book in self.books:
                if book.path == path:
                    getattr(book.window, "raise")()
                    return book
            try:
                with open(path, encoding="utf-8") as f:
                    nb = nblib.load(f.read())
            except (OSError, UnicodeDecodeError, nblib.NotebookError) as e:
                why = e.strerror if isinstance(e, OSError) and e.strerror else "it is not text in UTF-8" if isinstance(e, UnicodeDecodeError) else str(e)
                self.box(wimp.create_box("Message from Notebook", f"Could not open '{os.path.basename(path)}': {why}.", None, ["OK"]), None)
                return None
        else:
            nb = nblib.new_notebook()
        book = Book(self, path, nb)
        self.books.append(book)
        return book

    def box(self, box, answer, closed=None):
        self.boxes[box.id()] = (box, answer, closed)

    def save_box(self, name, write):
        box = wimp.create_save("Save as", name, "file_ipynb")
        self.saves[box.id()] = (box, write)

    def popup(self, title, entries):
        """A menu: (text, action) pairs; an entry with no action is greyed."""
        self.menu = [action for _, action in entries]
        wimp.show_menu(title, [{"text": text, "disabled": action is None} for text, action in entries])

    def help(self):
        if not wimp.offer_file(PAGE, "html"):
            import subprocess
            subprocess.Popen(["/bin/browse", PAGE], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def handle(self, e):
        kind, target = e["kind"], e["target"]
        book = self.windows.get(target)
        if kind == "file-offered":
            self.open(e["text"])
        elif kind == "item-drop" and book:
            for path in e["text"].split("\n"):
                if path.startswith("/") and path.lower().endswith(".ipynb"):
                    self.open(path)
        elif kind == "document-link" and book:
            book.link(e["text"])
        elif kind == "window-menu" and book:
            # (In the editor: the menu of the cell it holds.)
            book.menu(e["text"]) if target == book.id else book.cell_menu(book.editing)
        elif kind == "form-button" and book:
            book.button(target, e["text"])
        elif kind == "form-changed" and book:
            book.changed(target, e["text"])
        elif kind == "key-press" and book:
            book.key(target, e["text"])
        elif kind == "window-changed" and book:
            book.text_changed(target)
        elif kind == "close-request" and book:
            book.close_asked(target)
        elif kind == "window-focus" and book and target == book.id and book.editor is not None:
            # (The editor stays in front of its notebook, as a pane would: a press in the notebook does not bury it.)
            getattr(book.editor, "raise")()
        elif kind == "menu-choice":
            action = self.menu[e["index"]] if 0 <= e["index"] < len(self.menu) else None
            self.menu = []
            if action:
                action()
        elif kind == "box-choice" and target in self.boxes:
            _, answer, _ = self.boxes.pop(target)
            if answer:
                answer(e["index"], e["text"])
        elif kind == "item-sent" and target in self.saves:
            box, write = self.saves.pop(target)
            box.close()
            write(e["text"])
        elif kind == "save-typed" and target in self.saves:
            if e["text"].startswith("/"):
                box, write = self.saves.pop(target)
                box.close()
                write(e["text"])
            else:
                self.box(wimp.create_box("Message from Notebook", "To save, drag the icon to a directory window, or type a full path such as /home/work.ipynb.", None, ["OK"]), None)
        elif kind == "window-closed":
            if target in self.boxes:
                _, _, closed = self.boxes.pop(target)
                if closed:
                    closed()
            self.saves.pop(target, None)
            if book:
                # (A window that went without asking: the desktop closed it for us.)
                book.close() if target == book.id else book.close_editor()
        elif kind == "quit-request":
            for b in self.books:
                b.pull()
            unsaved = [b.name() for b in self.books if b.modified]
            wimp.answer_quit(not unsaved)
            if unsaved:
                self.box(wimp.create_box("Notebook", f"{', '.join(unsaved)}: changes are not saved. Save or close {'it' if len(unsaved) == 1 else 'them'} first.", None, ["OK"]), None)

    def run(self):
        while self.books or self.boxes:
            busy = any(b.kernel is not None and (b.running is not None or b.state == "starting" or b.completing) for b in self.books)
            alive = any(b.kernel is not None for b in self.books)
            self.handle(wimp.poll(15 if busy else 500 if alive else -1))
            now = time.monotonic()
            for book in list(self.books):
                book.pump()
                if book.stale and now - book.shown_at >= EVERY:
                    book.show()
        for book in list(self.books):
            book.close()


def main(argv):
    paths = [os.path.abspath(p) for p in argv[1:]]
    # If Notebook is already running, it takes the files and this one has nothing to do.
    if paths and all(wimp.offer_file(p, "ipynb") for p in paths):
        return
    app = Notebook()
    for path in paths or [""]:
        app.open(path)
    app.run()


if __name__ == "__main__":
    main(sys.argv)
