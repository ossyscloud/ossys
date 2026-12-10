"""The Toolbox: an application's windows, menus and standard boxes, kept as objects in its
Res file, made by name; what happens to them comes back as events named by the file.

    from ossys import toolbox

    tb = toolbox.load()                      # $APP/Res; objects marked "auto" (the icon) are made now
    tb.entry("picture-menu", "grid", ticked=True)
    tb.run({"new.ok.clicked": make, "save-png.save": write, "quit": lambda e: False}, otherwise=on_wimp_event)

A Res file is JSON:

    {"format": "ossys-res", "version": 1,
     "include": ["Templates"],               # (optional) every window of these Templates files, as Window objects
     "objects": {
       "icon":  {"class": "Iconbar", "auto": true, "text": "Paint", "sprite": "!paint", "menu": "icon-menu", "event": "new"},
       "icon-menu": {"class": "Menu", "title": "Paint", "entries": [
                 {"name": "info", "text": "Info", "submenu": "info"},
                 {"name": "quit", "text": "Quit", "event": "quit"}]},
       "info":  {"class": "ProgInfo", "purpose": "Pictures", "author": "OSSys", "licence": "BSD-3-Clause", "version": "1.0"},
       "new":   {"class": "Window", "title": "Create new picture", "layout": "absolute", ..., "gadgets": [...]},
       "save":  {"class": "SaveAs", "title": "Save as", "file": "Picture.png", "type": "png"}}}

Classes (RISC OS's Toolbox's, in OSSys's terms):
  Window    a window template's body unchanged (ossys.templates), plus "menu" (a Menu shown by the menu button
            in it). A gadget may have "event" (the name its click or change is reported by), "validation" (see
            ossys.templates) and, for a button, "validate": true, so that the click is reported only when every
            gadget keeps to its validation (else a message says why, and nothing is reported).
  Menu      "title", "entries": each {name, text, event, keys, ticked, greyed, separator, field, submenu}. A
            submenu is another Menu, a ProgInfo or FileInfo (shown as its box, leading from the entry), a SaveAs
            (its save box: a name to type, an icon to drag), or a Window, Quit or DCS (chosen: shown). An entry
            may instead hold "entries" of its own: a submenu made with it (by set_entries, for a tree that
            changes); a choice there names its path, the entries' names from the menu's top joined by "/".
  ProgInfo  "About this program": title, name, purpose, author, licence, version, sprite. What is not given
            comes from the application's !Info file (lines `key = "value"`), the name from its directory.
  SaveAs    title, file (the name offered), type (its sprite file_<type>), path (the document's whole path:
            a name alone is saved beside it). Reports "<name>.save" with the whole path to save to.
  FileInfo  "About this file": title, file, type, sprite (else file_<type>), size, date, modified (yes or
            no); size and date from the file itself when not given.
  Quit      title, message, buttons (Discard, Cancel, Save): asked when the session is to end, or Quit chosen
            from a menu, while any window is modified (set_modified). Reports "<name>.quit" (go on: nothing
            unsaved, or Discard), "<name>.save" or "<name>.cancel", the value "menu" or "shutdown". With no
            message it says "<n> files modified".
  DCS       title, message, buttons: asked when the user closes a modified window. Reports "<name>.discard",
            "<name>.save" or "<name>.cancel", with the window, the value "close" (or "menu", chosen from a menu).
            A program asks one itself before something else that would lose the work with ask(name, window,
            message, why): the message says what is asked about, and the answer's value is `why`.
  Both are titled "Message from <the application>" unless the file gives a title.
  Iconbar   text, sprite, side (left, right), applet (true: an area the program draws, of "width"), menu (shown
            by the menu button), show (an object shown by a click), event (the click's name). A file dropped on
            it reports "<name>.dropped" with the paths.
Any object may be "auto": made when the file is loaded.

Event names: what the file says ("event"), else "<object>.<gadget>.clicked" (a button), "<object>.<gadget>.changed",
"<object>.closed", "<menu>.<entry>.chosen" (<entry> a path "a/b" for entries held by an entry), "<icon>.select", "<icon>.menu", and those above. An Event is
(name, object, component, value, window, wimp): name "" is a desktop event that is not the Toolbox's, in wimp.
"""

import json
import os
import time
from collections import namedtuple

import ossys
from ossys import templates, wimp

__all__ = ["load", "loads", "Toolbox", "Event", "CLASSES", "OBJECT_KEYS", "ENTRY_KEYS", "dumps"]

FORMAT = "ossys-res"
CLASSES = ("Window", "Menu", "ProgInfo", "SaveAs", "FileInfo", "Quit", "DCS", "Iconbar")
# The order keys are written in (dumps), class by class.
OBJECT_KEYS = {
    "Window": ["class", "auto", *templates.WINDOW_KEYS[:-1], "menu", "gadgets"],
    "Menu": ["class", "auto", "title", "entries"],
    "ProgInfo": ["class", "auto", "title", "name", "purpose", "author", "licence", "version", "sprite"],
    "SaveAs": ["class", "auto", "title", "file", "type", "sprite", "path", "event"],
    "FileInfo": ["class", "auto", "title", "file", "type", "sprite", "size", "date", "modified"],
    "Quit": ["class", "auto", "title", "message", "buttons"],
    "DCS": ["class", "auto", "title", "message", "buttons"],
    "Iconbar": ["class", "auto", "text", "sprite", "side", "applet", "width", "menu", "show", "event"],
}
ENTRY_KEYS = ["name", "text", "event", "keys", "ticked", "greyed", "separator", "field", "submenu", "entries"]

Event = namedtuple("Event", "name object component value window wimp")


def _id(w):
    if w is None or isinstance(w, int):
        return w
    return w.id if isinstance(w, templates.TemplateWindow) else w.id()


class Toolbox:
    """The objects of a Res file, by name."""

    def __init__(self, data, directory=""):
        if data.get("format") != FORMAT:
            raise ValueError(f"not a Res file (format {data.get('format')!r})")
        self.data, self.directory, self.objects = data, directory, {}
        for inc in data.get("include", []):
            for name, body in templates.load(os.path.join(directory, inc)).windows.items():
                self.objects[name] = {"class": "Window", **body}
        for name, body in data.get("objects", {}).items():
            if body.get("class") not in CLASSES:
                raise ValueError(f"object {name!r}: no such class {body.get('class')!r}")
            self.objects[name] = json.loads(json.dumps(body))
        self.shown = {}        # object name -> the window show() made of it (a Window, ProgInfo or FileInfo)
        self.made = {}         # window id -> (object name, TemplateWindow)
        self.icons = {}        # object name -> its icon or applet
        self.icon_ids = {}     # icon id -> object name
        self.menus = {}        # window id -> the Menu its menu button shows
        self.boxes = {}        # box id -> (object name, window id, why)
        self.saves = {}        # save box id -> (object name, box)
        self.modified = {}     # window id -> (DCS object name, the window)
        self.titles = {}       # window id -> (its title without the star, the window)
        self.actions, self.menu_from = [], None
        self.app = self._app_name()
        for name, body in list(self.objects.items()):
            if body.get("auto"):
                self.create(name)

    # ---- the file's facts ----

    def _class(self, name):
        if name not in self.objects:
            raise KeyError(f"no object {name!r} in the Res file")
        return self.objects[name]["class"]

    def _first(self, cls):
        return next((n for n, b in self.objects.items() if b["class"] == cls), None)

    def _bang_info(self):
        """The application's !Info (lines `key = "value"`), for what a ProgInfo does not say."""
        out = {}
        try:
            with open(os.path.join(self.directory, "!Info"), encoding="utf-8") as f:
                for line in f:
                    key, eq, value = line.partition("=")
                    if eq and value.strip().startswith('"'):
                        out[key.strip()] = value.strip().strip('"')
        except OSError:
            pass
        return out

    def _app_name(self):
        info = self._first("ProgInfo")
        return (info and self.objects[info].get("name")) or self._bang_info().get("name") \
            or os.path.basename(self.directory.rstrip("/")).lstrip("!") or "this program"

    def _prog_info(self, name):
        b, more = self.objects[name], self._bang_info()
        return {k: str(b.get(k) or more.get(k) or "") for k in ("purpose", "author", "licence", "version")} | {
            "title": b.get("title") or "About this program", "name": b.get("name") or self.app,
            "sprite": b.get("sprite") or "!" + self.app.lower()}

    def _file_info(self, name):
        b = self.objects[name]
        f, kind = str(b.get("file", "")), str(b.get("type", ""))
        size, date = b.get("size"), b.get("date")
        if f.startswith("/") and (size is None or date is None):
            try:
                st = os.stat(f)
                size = st.st_size if size is None else size
                date = time.strftime("%H:%M:%S %d-%b-%Y", time.localtime(st.st_mtime)) if date is None else date
            except OSError:
                pass
        modified = b.get("modified")
        return {"title": b.get("title") or "About this file", "sprite": b.get("sprite") or "file_" + (kind or "xxx"), "modified": "YES" if modified in (True, "yes", "on") else "NO",
                "type": kind, "name": f, "size": "" if size is None else f"{size} bytes", "date": "" if date is None else str(date)}

    def info_lines(self, name):
        """A ProgInfo's or FileInfo's box as a menu entry's info lines."""
        if self._class(name) == "ProgInfo":
            i = self._prog_info(name)
            rows = [("Name", i["name"]), ("Purpose", i["purpose"]), ("Author", i["author"]), ("Licence", i["licence"]), ("Version", i["version"])]
        else:
            i = self._file_info(name)
            rows = [("Modified", i["modified"]), ("Type", i["type"]), ("Name", i["name"]), ("Size", i["size"]), ("Date", i["date"])]
        return [f"{i['title']}\t{i['sprite']}"] + [f"{k}: {v}" for k, v in rows if v]

    def _info_body(self, name):
        """A ProgInfo or FileInfo as a window: its sprite, and a display field for each fact."""
        lines = self.info_lines(name)
        title, _, sprite = lines[0].partition("\t")
        gadgets = [{"type": "sprite", "name": "icon", "value": sprite, "x": 0, "y": 0, "width": 40, "height": 40}]
        for n, line in enumerate(lines[1:]):
            label, _, value = line.partition(": ")
            gadgets += [{"type": "label", "name": "label-" + label.lower(), "text": label, "x": 50, "y": 30 * n + 3, "width": 70, "height": 22},
                        {"type": "display", "name": label.lower(), "value": value, "x": 126, "y": 30 * n, "width": 230, "height": 26}]
        return {"title": title, "layout": "absolute", "width": 356, "height": max(40, 30 * len(lines[1:]) - 4),
                "flags": {"closable": True}, "gadgets": gadgets}

    # ---- making and showing ----

    def create(self, name, title=None, values=None, options=None, x=None, y=None, beside=None):
        """Makes an object: a Window anew each time (a TemplateWindow), an Iconbar's icon (returned); any other is shown."""
        cls, b = self._class(name), self.objects[name]
        if cls == "Window":
            w = templates.TemplateWindow(name, b, title, values, options, x, y, beside)
            self.made[w.id] = (name, w)
            self.titles[w.id] = (str(title or b.get("title", name)), w)
            if b.get("menu"):
                self.menus[w.id] = b["menu"]
            return w
        if cls == "Iconbar":
            if b.get("applet"):
                icon = wimp.create_applet(str(b.get("text", self.app)), int(b.get("width", 0)), b.get("side", "right"))
            else:
                icon = wimp.create_icon(str(b.get("text", self.app)), str(b.get("sprite", "!" + self.app.lower())), b.get("side", "right"))
            self.icons[name] = icon
            self.icon_ids[icon.id()] = name
            return icon
        return self.show(name, title=title, x=x, y=y, beside=beside)

    def show(self, name, title=None, x=None, y=None, beside=None, window=None):
        """Shows an object: a Window (one made by show, raised if it is open), a ProgInfo or FileInfo as a window, a
        SaveAs's save box, a Quit or DCS box (for `window`), a Menu, or an Iconbar's icon. Returns what it made."""
        cls, b = self._class(name), self.objects[name]
        if cls in ("Window", "ProgInfo", "FileInfo"):
            if name in self.shown:
                getattr(self.shown[name].window, "raise")()  # ("raise" is a word Python keeps)
                return self.shown[name]
            body = b if cls == "Window" else self._info_body(name)
            w = templates.TemplateWindow(name, body, title, None, None, x, y, beside)
            self.made[w.id] = (name, w)
            self.titles[w.id] = (str(title or body.get("title", name)), w)
            if b.get("menu"):
                self.menus[w.id] = b["menu"]
            self.shown[name] = w
            return w
        if cls == "Menu":
            return self.show_menu(name)
        if cls == "SaveAs":
            kind = str(b.get("type", "") or "text")
            box = wimp.create_save(str(b.get("title", "Save as")), str(b.get("file", "")), str(b.get("sprite") or "file_" + kind))
            self.saves[box.id()] = (name, box)
            return box
        if cls in ("Quit", "DCS"):
            return self.ask(name, window, why="menu")
        if name not in self.icons:
            return self.create(name)
        return self.icons[name]

    def ask(self, name, window=None, message=None, why=""):
        """Shows a Quit or DCS box for `window`, saying `message` (else the object's own): what it is about. The
        answer ("<name>.discard", ".save", ".cancel"; a Quit's ".quit") has `why` as its value, so the program
        knows which of its actions it belongs to. Returns the box."""
        cls, b = self._class(name), self.objects[name]
        if cls not in ("Quit", "DCS"):
            raise ValueError(f"{name!r} is a {cls}, not a Quit or DCS")
        n = len(self.modified)
        box = wimp.create_box(str(b.get("title") or f"Message from {self.app}"),
                              str(message or b.get("message") or (f"{n} file{'' if n == 1 else 's'} modified" if cls == "Quit" else "This document has changes that have not been saved.")),
                              None, [str(t) for t in b.get("buttons", ["Discard", "Cancel", "Save"])][:3])
        self.boxes[box.id()] = (name, _id(window), str(why))
        return box

    def hide(self, name):
        """Takes an object away: the window show() made of it, its save boxes, its icon."""
        w = self.shown.pop(name, None)
        if w is not None:
            self._forget(w.id)
            w.close()
        for bid, (n, box) in list(self.saves.items()):
            if n == name:
                del self.saves[bid]
                box.close()
        icon = self.icons.pop(name, None)
        if icon is not None:
            self.icon_ids = {i: n for i, n in self.icon_ids.items() if n != name}
            icon.remove()

    def close(self, w):
        """Closes one window the Toolbox made (create() makes a Window anew each time) and lets it go."""
        for name, shown in list(self.shown.items()):
            if shown is w:
                del self.shown[name]
        self._forget(w.id)
        w.close()

    def window(self, name):
        """The window show() made of an object if it is open, else the first create() made of it that is."""
        return self.shown.get(name) or next((w for n, w in self.made.values() if n == name), None)

    def take_icon(self, name, icon):
        """An icon handed to the program (wimp.take_icons: a service's) as the Iconbar object `name`'s, so that its
        clicks, menu and drops are the Toolbox's as if it had made it."""
        if self._class(name) != "Iconbar":
            raise ValueError(f"{name!r} is not an Iconbar")
        self.icons[name] = icon
        self.icon_ids[icon.id()] = name

    def icon(self, name):
        """An Iconbar object's icon (or applet), once made."""
        return self.icons.get(name)

    def say(self, message):
        """A message in a box, "Message from <the application>"."""
        box = wimp.create_box(f"Message from {self.app}", message)
        self.boxes[box.id()] = ("", None, "message")

    # ---- properties ----

    def get(self, name, key, default=""):
        """An object's property, as the file has it or as set since."""
        return self.objects[name].get(key, default)

    def set(self, name, key, value):
        """Sets an object's property (a SaveAs's file or path, a FileInfo's file or modified, an Iconbar's text, a
        Window's title...). Shown at once where it shows; a menu or box shows it the next time."""
        self._class(name)
        self.objects[name][key] = value
        if key == "text" and name in self.icons:
            self.icons[name].set_name(str(value))
        if key == "title" and name in self.shown:
            self.set_title(self.shown[name], str(value))

    def entry(self, menu, entry, **props):
        """Sets a Menu entry's properties: text, ticked, greyed, keys, field, separator, submenu."""
        for en in self.objects[menu].get("entries", []):
            if en.get("name") == entry:
                en.update(props)
                return
        raise KeyError(f"no entry {entry!r} in the menu {menu!r}")

    def set_entries(self, menu, entries):
        """Replaces a Menu's entries (dicts with the keys of ENTRY_KEYS), for a list that changes: folders, files.
        An entry with "entries" of its own leads to them as a submenu; a choice there is reported with its path
        ("<entry>/<entry>", names from the top) as the component, and as "<menu>.<path>.chosen" unless it has an event."""
        if self._class(menu) != "Menu":
            raise ValueError(f"{menu!r} is not a Menu")
        self.objects[menu]["entries"] = json.loads(json.dumps(list(entries)))
        self.actions = []

    # ---- menus ----

    def attach_menu(self, window, menu):
        """The menu button in `window` (any of the program's windows) shows the Menu `menu`."""
        self.menus[_id(window)] = menu

    def show_menu(self, name, window=None):
        """Shows a Menu where the menu button was last pressed, with its submenus and boxes."""
        entries, actions = [], []
        self._build(name, -1, entries, actions, 0)
        self.actions, self.menu_from = actions, _id(window)
        wimp.show_menu(str(self.objects[name].get("title", self.app)), entries)

    def _build(self, menu, parent, entries, actions, depth, held=None, path=""):
        for en in self.objects[menu].get("entries", []) if held is None else held:
            sub = en.get("submenu")
            cls = self.objects[sub]["class"] if sub in self.objects else None
            at = len(entries)
            e = {"text": str(en.get("text", "")), "parent": parent, "ticked": bool(en.get("ticked")), "disabled": bool(en.get("greyed")),
                 "keys": str(en.get("keys", "")), "separator": bool(en.get("separator"))}
            if en.get("field") is not None and cls is None:
                e["field"] = str(en["field"])
            if cls in ("ProgInfo", "FileInfo"):
                e["info"] = self.info_lines(sub)
            entries.append(e)
            # (Entries an entry holds: a submenu made with it, whose choices name their path from the menu's top.)
            inner = en.get("entries") if cls is None and isinstance(en.get("entries"), list) else None
            here = path + "/" + str(en.get("name", "")) if path else str(en.get("name", ""))
            actions.append(None if cls in ("ProgInfo", "FileInfo", "Menu", "SaveAs") or inner else ("entry", menu, en, sub, cls, here))
            if inner and depth < 8:
                self._build(menu, at, entries, actions, depth + 1, inner, here)
            elif cls == "Menu" and depth < 8:
                self._build(sub, at, entries, actions, depth + 1)
            elif cls == "SaveAs":
                s = self.objects[sub]
                entries.append({"text": "", "parent": at, "field": str(s.get("file", "")),
                                "info": [f"{s.get('title', 'Save as')}\t{s.get('sprite') or 'file_' + str(s.get('type') or 'text')}"]})
                actions.append(("save", sub))

    def _save_path(self, name, text):
        if text.startswith("/"):
            return text
        base = str(self.objects[name].get("path", ""))
        return os.path.join(os.path.dirname(base), text) if base.startswith("/") else None

    def _saved(self, name, text, e, window=None):
        path = self._save_path(name, text)
        if path is None:
            self.say("To save, drag the icon to a directory window, or type a full path.")
            return None
        return Event(self.objects[name].get("event") or f"{name}.save", name, "", path, window, e)

    def _chosen(self, index, text, e):
        if not 0 <= index < len(self.actions) or self.actions[index] is None:
            return None
        if self.actions[index][0] == "save":
            # (From a menu's save field: the window is the one the menu was for, as for any entry.)
            return self._saved(self.actions[index][1], text, e, self.menu_from)
        _, menu, en, sub, cls, path = self.actions[index]
        if cls in ("Window",):
            self.show(sub, beside=self.menu_from)
        elif cls == "Quit":
            return self.quit(sub, e)
        elif cls == "DCS":
            self.ask(sub, self.menu_from, why="menu")
        if cls and not en.get("event"):
            return None
        return Event(en.get("event") or f"{menu}.{path}.chosen", menu, path, text, self.menu_from, e)

    # ---- unsaved work ----

    def set_modified(self, window, modified=True, dcs=None):
        """Whether a window holds unsaved work: while it does, closing it asks (the DCS object `dcs`, else the file's
        first), and so does ending the session or Quit from a menu (the file's Quit object). Its title (one the
        Toolbox made, or set by set_title) starts with "* " while it does."""
        wid = _id(window)
        handle = window.window if isinstance(window, templates.TemplateWindow) else window
        was = wid in self.modified
        if modified:
            self.modified[wid] = (dcs or self._first("DCS"), window)
            if not was:
                handle.set_ask_close(True)
        elif self.modified.pop(wid, None) is not None:
            handle.set_ask_close(False)
        if was != bool(modified) and wid in self.titles:
            self.set_title(window, self.titles[wid][0])

    def set_title(self, window, title):
        """Sets a window's title, kept with "* " in front while the window is modified (set_modified)."""
        wid = _id(window)
        self.titles[wid] = (str(title), window)
        handle = window.window if isinstance(window, templates.TemplateWindow) else window
        handle.set_title(("* " if wid in self.modified else "") + str(title))

    def quit(self, name=None, e=None, why="menu"):
        """Quit, as a Quit object has it: asks first if any window is modified, else reports "<name>.quit" at once."""
        name = name or self._first("Quit") or ""
        if self.modified and name:
            self.ask(name, why=why)
            return None
        return Event(f"{name}.quit", name, "", why, None, e)

    # ---- events ----

    def _forget(self, wid):
        self.made.pop(wid, None)
        self.menus.pop(wid, None)
        self.modified.pop(wid, None)
        self.titles.pop(wid, None)
        templates._windows.pop(wid, None)

    def event(self, e):
        """A desktop event as the Toolbox has it: an Event (name "" for one that is not the Toolbox's), or None when
        the Toolbox has dealt with it itself (a menu shown, a box answered, a value refused)."""
        kind, target = e["kind"], e.get("target", 0)
        if target in self.made:
            name, w = self.made[target]
            te = templates.event(e)
            if te is not None:
                gadget = next((g for g in w.body.get("gadgets", []) if g.get("name") == te.name), {})
                if te.kind == "clicked":
                    if gadget.get("validate"):
                        bad = w.check()
                        if bad:
                            self.say(bad[1])
                            return None
                    return Event(gadget.get("event") or f"{name}.{te.name}.clicked", name, te.name, "", w, e)
                if te.kind == "changed":
                    return Event(gadget.get("event") or f"{name}.{te.name}.changed", name, te.name, te.value, w, e)
                if te.kind == "closed":
                    self._forget(target)
                    if self.shown.get(name) is w:
                        del self.shown[name]
                    return Event(f"{name}.closed", name, "", "", w, e)
                if te.kind == "text":
                    return Event(f"{name}.{te.name}.text", name, te.name, te.value, w, e)
                return Event(f"{name}.edited", name, "", te.value, w, e)
        if kind == "menu-choice" and self.actions:
            return self._chosen(e["index"], e.get("text", ""), e)
        if kind == "box-choice" and target in self.boxes:
            name, wid, why = self.boxes.pop(target)
            if why == "message" or not name:
                return None
            cls = self.objects[name]["class"]
            action = ("quit" if cls == "Quit" else "discard", "cancel", "save")[min(2, max(0, e["index"]))]
            window = self.modified.get(wid, (None, wid))[1] if wid is not None else None
            return Event(f"{name}.{action}", name, "", why, window, e)
        if kind in ("item-sent", "save-typed") and target in self.saves:
            name, box = self.saves[target]
            event = self._saved(name, e["text"], e)
            if event is not None:
                del self.saves[target]
                box.close()
            return event
        if kind == "window-closed" and (target in self.saves or target in self.boxes):
            self.saves.pop(target, None)
            self.boxes.pop(target, None)
            return None
        icon = self.icon_ids.get(target)
        if icon is not None and (kind == "icon-click" or (kind == "pointer-down" and self.objects[icon].get("applet"))):
            b = self.objects[icon]
            if e["button"] == 2:
                if b.get("menu"):
                    return self.show_menu(b["menu"])
                return Event(f"{icon}.menu", icon, "", "", None, e)
            if b.get("show"):
                self.show(b["show"])
            if b.get("event") or not b.get("show"):
                return Event(b.get("event") or f"{icon}.select", icon, "", "", None, e)
            return None
        if icon is not None and kind == "item-drop":
            return Event(f"{icon}.dropped", icon, "", e["text"], None, e)
        if target in self.menus and (kind == "window-menu" or (kind == "pointer-down" and e["button"] == 2)):
            return self.show_menu(self.menus[target], target)
        if kind == "close-request" and target in self.modified and self.modified[target][0]:
            self.ask(self.modified[target][0], target, why="close")
            return None
        if kind == "quit-request" and self._first("Quit"):
            wimp.answer_quit(not self.modified)
            return self.quit(e=e, why="shutdown") if self.modified else None
        return Event("", "", "", "", None, e)

    def poll(self, timeout_ms=-1):
        """The next event for the program: an Event with a name, or name "" for a desktop event of its own (in
        wimp; kind "none" when the time ran out)."""
        until = None if timeout_ms < 0 else time.monotonic() + timeout_ms / 1000
        while True:
            left = -1 if until is None else max(0, int((until - time.monotonic()) * 1000))
            e = wimp.poll(left)
            event = self.event(e)
            if event is not None:
                return event
            if until is not None and time.monotonic() >= until:
                return Event("", "", "", "", None, dict(e, kind="none"))

    def run(self, handlers, otherwise=None, timeout_ms=-1):
        """Calls handlers[name](event) for each named event, otherwise(wimp_event) for the rest, until one returns False."""
        while True:
            event = self.poll(timeout_ms)
            h = handlers.get(event.name) if event.name else otherwise
            if h is not None and h(event if event.name else event.wimp) is False:
                return


def loads(text, directory=""):
    return Toolbox(json.loads(text), directory)


def load(path=None):
    """A Res file (by default the application's: $APP/Res), its "auto" objects made."""
    path = path or os.path.join(os.environ.get("APP", "."), "Res")
    with open(path, encoding="utf-8") as f:
        return loads(f.read(), os.path.dirname(os.path.abspath(path)))


def _ordered(obj, keys):
    return {k: obj[k] for k in keys if k in obj} | {k: obj[k] for k in obj if k not in keys}


def _entries(entries):
    return [_ordered(en, ENTRY_KEYS) | ({"entries": _entries(en["entries"])} if isinstance(en.get("entries"), list) else {}) for en in entries]


def dumps(data):
    """A Res file as text: pretty, keys in a fixed order (as templates.dumps writes a Templates file)."""
    out = {"format": FORMAT, "version": data.get("version", 1)}
    if data.get("include"):
        out["include"] = list(data["include"])
    out["objects"] = {}
    for name, body in data.get("objects", {}).items():
        b = _ordered(body, OBJECT_KEYS.get(body.get("class"), ["class"]))
        if "gadgets" in b:
            b["gadgets"] = [_ordered(g, templates.GADGET_KEYS) for g in b["gadgets"]]
            for g in b["gadgets"]:
                if isinstance(g.get("validation"), dict):
                    g["validation"] = _ordered(g["validation"], templates.VALIDATION_KEYS)
        if "entries" in b:
            b["entries"] = _entries(b["entries"])
        out["objects"][name] = b
    return json.dumps(out, indent=2, ensure_ascii=False) + "\n"
