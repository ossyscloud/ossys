#!/bin/python
"""!TaskList: a button on the icon bar for each window, as ROX's panel has.

A button shows a window's sprite and its title (for a frame of tabs, the tab in front's and
how many tabs there are). The window with the keyboard has its button pressed in; an iconised
one is dimmed and in brackets. A click brings a window to the front with the keyboard; on the
one that has it, iconises it; on an iconised one, brings it back. The menu button on a button
gives that window's menu (Bring to front, Iconise or Restore, Move to workspace, Close; and, when
its task has other windows, Bring all of the task's windows to front), and
the applet's own entries (Show windows from all workspaces, Quit).

The applet takes the room the icon bar has left, and its buttons share it. It shows iconised
windows itself, so that where windows.iconise-to says "task list" (as the Modern style does)
an iconised window leaves the screen with no pinboard icon. It needs the window list, which
its !Boot asks to be granted.
"""

from ossys import wimp, windows

GAP = 4            # between buttons
WIDEST = 220       # a button's most width


class TaskList:
    def __init__(self):
        self.watch = windows.watch()
        self.presenter = windows.present_iconised()
        self.options = wimp.watch_options(["theme."])
        self.applet = wimp.create_applet("the task list", 0, "left")
        self.width = self.height = 0
        self.everywhere = wimp.get_option("tasklist.all") == "on"
        self.buttons = []       # (x, width, window) as last drawn
        self.menu = []          # what each entry of the menu that is up does
        self.widths = {}        # text widths measured, by (text, size)
        self.dirty = False

    def shown(self):
        """The windows to show, a frame of tabs as one (its tab in front), in the order they opened."""
        here = windows.workspace()
        listed = windows.list()
        tabs = {}
        for w in listed:
            if w["group"]:
                tabs[w["group"]] = tabs.get(w["group"], 0) + 1
        out = [dict(w, tabs=tabs.get(w["group"], 1)) for w in listed
               if w["front"] and (self.everywhere or w["workspace"] in (here, -1))]
        return sorted(out, key=lambda w: w["id"])

    def measure(self, text, size):
        if (text, size) not in self.widths:
            self.widths[(text, size)] = wimp.measure_text(text, size, wimp.theme("font"))
        return self.widths[(text, size)]

    def fit(self, text, room, size):
        """The text, cut short with an ellipsis to fit `room` pixels."""
        if self.measure(text, size) <= room:
            return text
        cut = max(0, int(len(text) * room / max(1, self.measure(text, size))))
        while cut > 0 and self.measure(text[:cut] + "…", size) > room:
            cut -= 1
        return text[:cut] + "…" if cut else ""

    def draw(self):
        if not self.width:
            return
        t = wimp.theme
        size = int(t("font-size") or 12)
        shown = self.shown()
        high = min(self.height - 12, 36)
        top = (self.height - high) // 2
        each = min(WIDEST, (self.width - GAP * max(0, len(shown) - 1)) // max(1, len(shown)))
        sprite = min(24, high - 8)
        p = wimp.Picture().font(size, t("font"))
        self.buttons = []
        for i, w in enumerate(shown):
            x = i * (each + GAP)
            self.buttons.append((x, each, w))
            pressed = w["focused"] and not w["iconised"]
            p.colour(t("button-pressed-bg" if pressed else "button-bg")).rect(x, top, each, high)
            p.colour(t("edge" if pressed else "bar-light")).line(x + 1, top + 1, x + each - 2, top + 1).line(x + 1, top + 1, x + 1, top + high - 2)
            p.colour(t("edge")).box(x, top, each - 1, high - 1)
            if each > sprite + 12:
                p.sprite(w["sprite"], x + 6, top + (high - sprite) // 2, sprite, sprite)
            title = w["title"] + (f" ({w['tabs']})" if w["tabs"] > 1 else "")
            if w["iconised"]:
                title = f"[{title}]"
            room = each - sprite - 18
            if room > 8:
                p.colour(t("disabled" if w["iconised"] else "bar-text")).text(x + sprite + 12, top + high // 2 + size // 2 - 1, self.fit(title, room, size))
        self.applet.draw(str(p))

    def window_at(self, x):
        return next((w for bx, bw, w in self.buttons if bx <= x < bx + bw), None)

    def click(self, w):
        if w["iconised"]:
            windows.raise_window(w["id"])
        elif w["focused"]:
            windows.iconise(w["id"])
        else:
            windows.raise_window(w["id"])

    def show_menu(self, w):
        entries, self.menu = [], []

        def add(entry, action=None):
            entries.append(entry if isinstance(entry, dict) else {"text": entry})
            self.menu.append(action)
            return len(entries) - 1

        if w:
            wid = w["id"]
            add("Bring to front", lambda: windows.raise_window(wid))
            task = w["task"]
            if sum(1 for x in windows.list() if x["front"] and x["task"] == task) > 1:
                add(f"Bring all of {task[:30]} to front", lambda: self.task_to_front(task))
            if w["iconised"]:
                add("Restore", lambda: windows.raise_window(wid))
            else:
                add("Iconise", lambda: windows.iconise(wid))
            count = windows.workspace_count()
            if count > 1:
                parent = add("Move to workspace")
                for n in range(count):
                    add({"text": str(n + 1), "parent": parent, "ticked": w["workspace"] == n}, lambda n=n: windows.move_to_workspace(wid, n))
            add({"text": "Close", "separator": True}, lambda: windows.close(wid))
        add({"text": "Show windows from all workspaces", "ticked": self.everywhere}, self.toggle_everywhere)
        add("Quit", self.quit)
        wimp.show_menu(w["title"][:40] if w else "Task list", entries)

    def task_to_front(self, task):
        """Every window of a task brought forward, as the task manager's Bring to front does: those on the
        workspace shown (else on the workspace of its window in front of the others), lowest first, so that
        they keep their order and the frontmost has the keyboard."""
        mine = [x for x in windows.list() if x["front"] and x["task"] == task]
        if not mine:
            return
        here = windows.workspace()
        on = here if any(x["workspace"] == here for x in mine) else max(mine, key=lambda x: x["z"])["workspace"]
        for x in sorted(mine, key=lambda x: x["z"]):
            if x["workspace"] in (on, -1):
                windows.raise_window(x["id"])

    def toggle_everywhere(self):
        self.everywhere = not self.everywhere
        wimp.set_option("tasklist.all", "on" if self.everywhere else "off")
        self.dirty = True

    def quit(self):
        raise SystemExit(0)

    def handle(self, e):
        kind = e["kind"]
        if kind == "window-resized":
            self.width, self.height = e["x"], e["y"]
            self.dirty = True
        elif kind == "windows-changed":
            # (Where a window is on the screen does not change its button.)
            self.dirty = self.dirty or e["text"] != "moved"
        elif kind in ("workspace-changed", "option-changed"):
            self.widths.clear()
            self.dirty = True
        elif kind == "pointer-down":
            w = self.window_at(e["x"])
            if e["button"] == 2:
                self.show_menu(w)
            elif w:
                self.click(w)
        elif kind == "menu-choice" and 0 <= e["index"] < len(self.menu) and self.menu[e["index"]]:
            self.menu[e["index"]]()

    def run(self):
        while True:
            self.handle(wimp.poll())
            # Whatever else has come is taken in before drawing once.
            while self.dirty:
                e = wimp.poll(0)
                if e["kind"] == "none":
                    self.dirty = False
                    self.draw()
                else:
                    self.handle(e)


def first_copy():
    """Whether this is the only one running. Its only role is the applet, however it was started
    (OSSYS_STARTED_AS=applet by the Services module for the bar, or a double-click: then it sits
    among running tasks unless the bar's layout lists it). Every copy claims the pseudo-type
    "tasklist-running"; a second is refused by the first and ends at once. (The claim lasts as long as the program.)"""
    global CLAIM
    if wimp.offer_file("/apps/Utilities/!TaskList", "tasklist-running"):
        return False
    CLAIM = wimp.claim_files(["tasklist-running"])
    return True


if __name__ == "__main__":
    if first_copy():
        TaskList().run()
