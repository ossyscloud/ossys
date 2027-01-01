"""The Icon bar section's own window: what is on the icon bar, in order.

The bar's layout is one stored list, the option "iconbar.layout": entries one to a line, a line
"|" between the left of the bar and the right. An entry is an application's directory, or that
and ":<name>" for one icon of an application with several ("/apps/!Filer:Files"), which may
carry after "=" the directory its program opens ("/apps/!Filer:Home=/home": the Filer sets it,
from its icon's menu); the part before "=" is the entry's key. This window
shows the list as rows: the left side, a divider, the right side, a second divider, and under
that the applications known to have something to show on the bar that are not on it.

  - a row dragged onto another goes before it (onto a divider: to the end of the side above
    it; onto anything under "Not on the bar": off the bar);
  - an application dragged here from a directory viewer is added (the Filer: a new icon of its
    own, opening /home; the task manager is refused, as its icon is always there);
  - the menu button on a row gives Remove, or Add for one that is not on the bar.

While the window is open the bar can be edited in place too (wimp.edit_bar): the desktop asks
for each change with a "bar-edit" event, and what it asks for is checked here before it is set.
Every change is put into effect at once; the section's Cancel puts back what was there.
"""

import os

import ossys
from ossys import wimp

LAYOUT = "iconbar.layout"
DIVIDER = "|"
MOST = 64
RUNS = ("!Run.py", "!Run.js", "!Run")
FILER = "/apps/!Filer"
HINT = "Drag a row to move it, or an application here to add it. The menu button removes it or moves it up or down."


def key(entry):
    """What names an entry's icon: the entry without the directory after "=" (as barKey in packages/abi/src/bar.ts)."""
    head, eq, _ = entry.partition("=")
    return head if eq and ":" in head.rpartition("/")[2] else entry


# Entries a layout stored earlier may hold, read as what stands for them now (BAR_RENAMED in
# packages/abi/src/bar.ts): Apps was one of the Filer's icons until 1 Dec 2026, and Apps, CPU,
# Pager, Storage, Tasks and TaskList moved into /apps/Utilities on 5 Dec 2026; CPU became Usage on 1 Jan 2027.
RENAMED = {"/apps/!Filer:Apps": "/apps/Utilities/!Apps",
           **{f"/apps/!{name}": f"/apps/Utilities/!{name}" for name in ("Apps", "Pager", "Storage", "Tasks", "TaskList")},
           "/apps/!CPU": "/apps/Utilities/!Usage", "/apps/Utilities/!CPU": "/apps/Utilities/!Usage"}
# And those of applications that are gone, read as nothing (BAR_GONE): Host, since 5 Dec 2026.
GONE = {"/apps/!Host"}


def parse(text):
    """The layout an option's text holds: (left, right)."""
    left, right = [], []
    side = left
    seen = set()
    for line in (RENAMED.get(l.strip(), l.strip()) for l in text.split("\n")):
        if line == DIVIDER:
            side = right
        elif line.startswith("/") and key(line) not in GONE and key(line) not in seen and len(seen) < MOST:
            seen.add(key(line))
            side.append(line)
    return left, right


def form(left, right):
    return "\n".join([*left, DIVIDER, *right])


def app_of(entry):
    """The application directory an entry is of."""
    head, _, leaf = entry.rpartition("/")
    return f"{head}/{leaf.partition(':')[0]}"


def encode(entry):
    # (A row's data must not read as a path: dropped on a directory viewer it would be copied there.)
    return "bar:" + entry.replace("%", "%25").replace("/", "%2F")


def decode(data):
    return data[4:].replace("%2F", "/").replace("%25", "%")


def resident():
    """The applications whose icon is the system's own, at the far right: never in the layout."""
    try:
        declared = ossys.lookup("ossys:system/services@0.2").list()
    except ossys.Error:
        declared = []
    return {os.path.dirname(s["program"].split(" ")[0]): s["name"] for s in declared if any(p.startswith("icon:far-right:") for p in s["provides"])}


def known():
    """The entries services give the bar, as {entry: (name, sprite)}: their icons, and the areas applets draw."""
    found = {}
    try:
        declared = ossys.lookup("ossys:system/services@0.2").list()
    except ossys.Error:
        declared = []
    for s in declared:
        directory = os.path.dirname(s["program"].split(" ")[0])
        if not os.path.basename(directory).startswith("!"):
            continue
        icons = [p.split(":", 3) for p in s["provides"] if p.startswith(("icon:left:", "icon:right:"))]
        for _, _, sprite, name in icons:
            # (As barEntries in packages/abi/src/bar.ts: ":<name>" for one icon of several, or one named other than its application.)
            several = len(icons) > 1 or name != os.path.basename(directory)[1:]
            found[f"{directory}:{name}" if several else directory] = (name, sprite)
        for p in s["provides"]:
            if p.startswith("applet:"):
                found[directory] = (p[7:], os.path.basename(directory).lower())
    return found


class Pane:
    """The list, in the icons window Configure made for the section."""

    def __init__(self, window):
        self.window = window
        self.id = window.id()
        self.rows = []      # (kind, entry): kind is "left", "right", "off", or "divider" (entry: the side it ends)
        self.menu = []      # what each entry of the menu that is up does
        self.box = None     # a message that is up
        self.editing = wimp.edit_bar()
        self.watch = wimp.watch_options([LAYOUT, "desktop.style"])
        window.set_layout("full")
        window.set_status(HINT)
        self.show()

    def close(self):
        self.editing.close()
        self.watch.close()

    def layout(self):
        return parse(wimp.get_option(LAYOUT))

    def show(self):
        left, right = self.layout()
        services = known()
        on = {key(e) for e in left + right}
        off = [e for e in services if e not in on]
        self.rows = ([("left", e) for e in left] + [("divider", "left")] + [("right", e) for e in right]
                     + [("divider", "right")] + [("off", e) for e in off])
        items = []
        for kind, entry in self.rows:
            if kind == "divider":
                name = "Right side of the bar" if entry == "left" else "Not on the bar"
                items.append({"name": name, "sprite": "bar_divider", "data": "", "detail": "", "x": 0, "y": 0})
                continue
            leaf = os.path.basename(key(entry))
            name, sprite = services.get(key(entry), (leaf.partition(":")[2] or leaf[1:], leaf.lower() if ":" not in leaf else "bar_home"))
            detail = {"left": "Left", "right": "Right", "off": ""}[kind]
            if key(entry) != entry:
                detail += f", opens {entry[len(key(entry)) + 1:]}"
            items.append({"name": name, "sprite": sprite, "data": encode(entry), "detail": detail, "x": 0, "y": 0})
        self.window.set_items(items)

    def entries_for(self, path):
        """The entries a path adds to the bar: itself if it is one, or an application; each icon of an application with several."""
        services = known()
        path = path.rstrip("/")
        if path in resident():
            self.say(f"{resident()[path]} is already resident: it is the icon at the far right of the icon bar.")
            return []
        if path == FILER:
            # Another icon of the Filer's own, which opens /home until its menu sets another directory.
            names = {key(e).rpartition(":")[2] for e in self.layout()[0] + self.layout()[1] if key(e).startswith(FILER + ":")}
            name = next(n for n in ("Home", *(f"Home {i}" for i in range(2, MOST + 2))) if n not in names)
            return [f"{FILER}:{name}=/home"]
        if path in services:
            return [path]
        several = [e for e in services if e.startswith(path + ":")]
        if several:
            return several
        if os.path.basename(path).startswith("!") and ":" not in os.path.basename(path) and any(os.path.exists(os.path.join(path, r)) for r in RUNS):
            return [path]
        return []

    def say(self, message):
        # (The box stays up until it is answered or the next takes its place.)
        self.box = wimp.create_box("Message from Configure", message)

    def put(self, left, right):
        if form(left, right) != form(*self.layout()):
            wimp.set_option(LAYOUT, form(left, right))
        self.show()

    def move(self, entries, kind, before):
        """Puts entries on a side ("off": on neither), before the entry given or at the end."""
        left, right = self.layout()
        keys = {key(e) for e in entries}
        left = [e for e in left if key(e) not in keys]
        right = [e for e in right if key(e) not in keys]
        side = left if kind == "left" else right
        if kind != "off":
            at = side.index(before) if before in side else len(side)
            side[at:at] = entries
        self.put(left, right)

    def dropped(self, lines, index):
        entries = []
        for line in lines:
            entries += [decode(line)] if line.startswith("bar:") else self.entries_for(line) if line.startswith("/") else []
        entries = list(dict.fromkeys(entries))
        if not entries:
            return
        kind, entry = self.rows[index] if 0 <= index < len(self.rows) else ("divider", "left")
        if kind == "divider":
            self.move(entries, entry, None)
        else:
            self.move(entries, kind, entry)

    def asked(self, text):
        """The desktop asks for this layout (the bar was edited in place): what is new in it must be something the bar can hold."""
        now = {key(e) for e in self.layout()[0] + self.layout()[1]}
        sides = []
        for side in parse(text):
            kept = []
            for entry in side:
                kept += [entry] if key(entry) in now else self.entries_for(entry)
            sides.append(list(dict.fromkeys(kept)))
        left, right = sides
        self.put(left, [e for e in right if key(e) not in {key(l) for l in left}])

    def show_menu(self, index):
        kind, entry = self.rows[index] if 0 <= index < len(self.rows) else ("divider", "")
        if kind == "divider":
            return
        if kind == "off":
            self.menu = [lambda: self.move([entry], "left", None), lambda: self.move([entry], "right", None)]
            wimp.show_menu("Icon bar", [{"text": "Add to the left"}, {"text": "Add to the right"}])
        else:
            # Up and Down move it one place within its side, as a drag to that place does.
            side = self.layout()[0 if kind == "left" else 1]
            at = side.index(entry) if entry in side else -1
            self.menu = [lambda: self.move([entry], "off", None), lambda: self.move([entry], kind, side[at - 1]), lambda: self.move([entry], kind, side[at + 2] if at + 2 < len(side) else None)]
            wimp.show_menu("Icon bar", [{"text": "Remove"}, {"text": "Up", "disabled": at <= 0}, {"text": "Down", "disabled": at < 0 or at >= len(side) - 1}])

    def handle(self, event):
        """Takes an event if it is this window's. True if it was."""
        kind = event["kind"]
        if kind == "bar-edit":
            self.asked(event["text"])
        elif kind == "option-changed":
            self.show()
        elif kind == "menu-choice" and self.menu:
            menu, self.menu = self.menu, []
            if 0 <= event["index"] < len(menu):
                menu[event["index"]]()
        elif event["target"] != self.id:
            return False
        elif kind == "item-drop":
            self.dropped(event["text"].split("\n"), event["index"])
        elif kind == "window-menu":
            self.show_menu(event["index"])
        else:
            return False
        return True
