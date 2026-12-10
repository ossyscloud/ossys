#!/bin/python
"""!Pager: the workspaces, on the icon bar, as ROX's pager shows them.

Each workspace is a small rectangle with outlines of its windows where they are on the screen;
the one shown is highlighted. A click shows a workspace; a window's outline dragged to another
workspace moves the window there. The menu sets how many workspaces there are (1 to 9) and
has Quit. It needs the window list, which its !Boot asks to be granted.
"""

from ossys import wimp, windows

GAP = 3         # between workspaces
EDGE = 5        # space around them
UNSEEN = "rgba(0,0,0,0)"


class Pager:
    def __init__(self):
        self.watch = windows.watch()
        self.options = wimp.watch_options(["theme."])
        self.applet = wimp.create_applet("the pager", 64, "right")
        self.width = self.height = 0
        self.cells = []         # (x, y, w, h) of each workspace, as last drawn
        self.outlines = []      # (cell, x, y, w, h, window id), front last
        self.drag = None        # while a window's outline is dragged: [window id, from x, from y, at x, at y, moved]
        self.menu = []

    def layout(self):
        """Where each workspace goes: one row, or two for four or more, to the screen's shape."""
        count = windows.workspace_count()
        rows = 2 if count >= 4 and self.height >= 40 else 1
        cols = -(-count // rows)
        high = (self.height - 2 * EDGE - GAP * (rows - 1)) // rows
        screen = (int(wimp.theme("desktop-width") or 1280), int(wimp.theme("desktop-height") or 656))
        wide = max(8, round(high * screen[0] / max(1, screen[1])))
        width = cols * wide + GAP * (cols - 1) + 2 * EDGE
        top = (self.height - rows * high - GAP * (rows - 1)) // 2
        self.cells = [(EDGE + (n % cols) * (wide + GAP), top + (n // cols) * (high + GAP), wide, high) for n in range(count)]
        return width, screen

    def draw(self):
        if not self.height:
            return
        width, screen = self.layout()
        if width != self.width:
            # A window-resized follows, and the drawing with it.
            self.applet.set_width(width)
            self.width = width
            return
        t = wimp.theme
        here = windows.workspace()
        listed = sorted((w for w in windows.list() if w["front"] and not w["iconised"]), key=lambda w: w["z"])
        # (Words drawn in no colour name the workspaces and windows, for screen readers and tests.)
        p = wimp.Picture().font(9)
        self.outlines = []
        for n, (x, y, w, h) in enumerate(self.cells):
            p.colour(t("highlight-bg" if n == here else "button-pressed-bg")).rect(x, y, w, h)
            p.colour(UNSEEN).text(x + 1, y + 10, f"Workspace {n + 1}" + (" (shown)" if n == here else ""))
            p.clip(x, y, w, h)
            sx, sy = w / max(1, screen[0]), h / max(1, screen[1])
            for win in listed:
                if win["workspace"] not in (n, -1):
                    continue
                box = (x + round(win["x"] * sx), y + round(win["y"] * sy), max(3, round(win["width"] * sx)), max(3, round(win["height"] * sy)))
                if self.drag and self.drag[5] and self.drag[0] == win["id"]:
                    continue
                self.outlines.append((n, *box, win["id"]))
                p.colour(t("bar-light" if win["focused"] else "button-bg")).rect(*box).colour(t("edge")).box(box[0], box[1], box[2] - 1, box[3] - 1)
                p.colour(UNSEEN).text(box[0], box[1] + 9, win["title"])
            p.unclip()
            p.colour(t("edge")).box(x, y, w - 1, h - 1)
        if self.drag and self.drag[5]:
            # The outline being dragged follows the pointer.
            gx, gy, gw, gh = self.drag[6]
            p.colour(t("edge")).box(gx + self.drag[3] - self.drag[1], gy + self.drag[4] - self.drag[2], gw, gh)
        self.applet.draw(str(p))

    def cell_at(self, x, y):
        return next((n for n, (cx, cy, w, h) in enumerate(self.cells) if cx <= x < cx + w and cy <= y < cy + h), None)

    def show_menu(self):
        count = windows.workspace_count()
        entries = [{"text": "Workspaces"}] + [{"text": str(n), "parent": 0, "ticked": n == count} for n in range(1, 10)]
        self.menu = [None] + [lambda n=n: wimp.set_option("desktop.workspaces", str(n)) for n in range(1, 10)]
        entries.append({"text": "Quit"})
        self.menu.append(self.quit)
        wimp.show_menu("Pager", entries)

    def quit(self):
        raise SystemExit(0)

    def handle(self, e):
        kind, x, y = e["kind"], e["x"], e["y"]
        if kind == "window-resized":
            self.width, self.height = x, y
            return True
        if kind in ("windows-changed", "workspace-changed", "option-changed"):
            return True
        if kind == "pointer-down" and e["button"] == 2:
            self.show_menu()
        elif kind == "pointer-down":
            # The window outline under the pointer (the frontmost), if any, may be dragged.
            under = [o for o in self.outlines if o[1] <= x < o[1] + o[3] and o[2] <= y < o[2] + o[4]]
            self.drag = [under[-1][5], x, y, x, y, False, under[-1][1:5]] if under else [None, x, y, x, y, False, None]
        elif kind == "pointer-move" and self.drag:
            self.drag[3:5] = [x, y]
            if self.drag[0] is not None and (self.drag[5] or abs(x - self.drag[1]) + abs(y - self.drag[2]) > 3):
                self.drag[5] = True
                return True
        elif kind == "pointer-up" and self.drag:
            window, moved, self.drag = self.drag[0], self.drag[5], None
            cell = self.cell_at(x, y)
            if moved and cell is not None:
                windows.move_to_workspace(window, cell)
            elif not moved and cell is not None:
                windows.switch_workspace(cell)
            return True
        elif kind == "menu-choice" and 0 <= e["index"] < len(self.menu) and self.menu[e["index"]]:
            self.menu[e["index"]]()
        return False

    def run(self):
        while True:
            dirty = self.handle(wimp.poll())
            # Whatever else has come is taken in before drawing once.
            while dirty:
                e = wimp.poll(0)
                if e["kind"] == "none":
                    self.draw()
                    break
                self.handle(e)


def first_copy():
    """Whether this is the only one running. Its only role is the applet, however it was started
    (OSSYS_STARTED_AS=applet by the Services module for the bar, or a double-click: then it sits
    among running tasks unless the bar's layout lists it). Every copy claims the pseudo-type
    "pager-running"; a second is refused by the first and ends at once. (The claim lasts as long as the program.)"""
    global CLAIM
    if wimp.offer_file("/apps/Utilities/!Pager", "pager-running"):
        return False
    CLAIM = wimp.claim_files(["pager-running"])
    return True


if __name__ == "__main__":
    if first_copy():
        Pager().run()
