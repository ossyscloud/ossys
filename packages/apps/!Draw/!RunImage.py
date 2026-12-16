#!/bin/python
"""!Draw: a vector drawing program.

    draw [file.draw]     (or double-click a Draw file, or !Draw in Apps)

Draw sits on the icon bar while it runs. A click on its icon starts a new drawing; the menu on
the icon has Info and Quit. Each drawing is a window, with the tools down its left edge: Select, Line,
Rectangle, Ellipse, Path and Text. Hold select and drag to draw; with the Select tool a click
picks the topmost object under the pointer and a drag moves it, a Ctrl-click adds an object to
the selection or takes it out, a drag from empty paper draws a box that selects everything
inside it, a drag of the handle at the bottom right of a selected object resizes what is
selected, and a double-click on text edits it. Shift held while drawing keeps a line to
multiples of 45 degrees and makes a rectangle square and an ellipse a circle. The menu has Misc (Info, Undo, Redo), Save (as a Draw
file or as SVG), Select (Select all, Clear, Delete, To front, To back, Group, Ungroup, Edit
text), Style (line colour, fill colour, line width and text size, for the selected objects and
for what is drawn next) and Enter (the tools). F3 opens the save box, Ctrl-S saves, F8 undoes, F9 redoes and Delete
deletes; the Select menu's entries have RISC OS Draw's keys (Ctrl-A, Ctrl-Z, Ctrl-X and so on).
A drawing with changes not saved has "* " at the front of its title; undoing back to what was
saved takes it away. Closing it then asks Discard, Cancel or Save, and Quit asks once for all.
A drawing is a page (A4, larger if what is drawn goes further) that scrolls in its window, the
tools staying at the window's left edge.
A Draw file is JSON: a list of objects, where a group is an object holding others.
Draw files opened while Draw is running are handed to it, so there is only ever one Draw.
The icon, the menus, Info, the save boxes and the boxes that ask are objects of its Res file (the
Toolbox); the drawings' canvases are its own.
"""

import copy
import json
import math
import os
import re
import sys

from ossys import toolbox, wimp


WIDTH, HEIGHT = 560, 400
# The tool strip is drawn in the canvas: STRIP wide, one tool to a CELL. Objects keep their
# positions in the drawing, which starts where the strip ends.
STRIP, CELL = 44, 40
TOOLS = ["Select", "Line", "Rectangle", "Ellipse", "Path", "Text"]
KINDS = {"Line": "line", "Rectangle": "rect", "Ellipse": "ellipse", "Path": "path"}
COLOURS = [("Black", "#000000"), ("White", "#ffffff"), ("Grey", "#888888"), ("Red", "#dd0000"),
           ("Orange", "#ff8800"), ("Yellow", "#ffdd00"), ("Green", "#00aa00"), ("Blue", "#0044dd")]
WIDTHS = [1, 2, 4, 8]
SIZES = [12, 18, 24, 36, 48]
TEXT_SIZE = 18
UNDOS = 100
# The page: A4 at 96 pixels to the inch; the work area grows past it to hold what is drawn, with MARGIN to spare.
PAGE, MARGIN = (794, 1123), 40


def shape(kind, points, line="#000000", fill=None, width=1, text="", size=TEXT_SIZE):
    """An object: a line, rect or ellipse between two points, a path through many, or text at
    one (only text has a size). A group is {"kind": "group", "objects": [...]}."""
    obj = {"kind": kind, "points": points, "line": line, "fill": fill, "width": width, "text": text}
    return {**obj, "size": size} if kind == "text" else obj


def leaves(obj):
    """The objects with points of their own: the object itself, or all those in a group, however deep."""
    return [leaf for o in obj["objects"] for leaf in leaves(o)] if obj["kind"] == "group" else [obj]


def tidy(n):
    """A number to two places, and whole if it can be: scaling must not fill files with digits."""
    n = round(n, 2)
    return int(n) if n == int(n) else n


def move(obj, dx, dy):
    for leaf in leaves(obj):
        leaf["points"] = [[x + dx, y + dy] for x, y in leaf["points"]]


def scale(obj, ax, ay, sx, sy):
    """Stretches an object about the point (ax, ay). Text keeps its shape and grows with its height."""
    for leaf in leaves(obj):
        leaf["points"] = [[tidy(ax + (x - ax) * sx), tidy(ay + (y - ay) * sy)] for x, y in leaf["points"]]
        if leaf["kind"] == "text":
            leaf["size"] = tidy(max(4, min(400, leaf["size"] * sy)))


# The pictures on the tools are objects too, drawn in their cells.
GLYPHS = {
    "Select": shape("path", [[14, 7], [14, 29], [20, 24], [24, 33], [28, 31], [24, 22], [31, 22], [14, 7]], fill="#000000"),
    "Line": shape("line", [[10, 30], [34, 10]], width=2),
    "Rectangle": shape("rect", [[9, 11], [35, 29]], width=2),
    "Ellipse": shape("ellipse", [[9, 11], [35, 29]], width=2),
    "Path": shape("path", [[9, 28], [13, 15], [18, 11], [22, 17], [23, 25], [28, 29], [33, 24], [35, 12]], width=2),
    "Text": shape("text", [[16, 27]], text="T"),
}


def constrain(kind, a, b):
    """Where a shape from a to b ends with Shift held: a line turns to the nearest 45 degrees,
    and a rectangle or ellipse is as high as it is wide."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    if kind == "line":
        angle, length = round(math.atan2(dy, dx) / (math.pi / 4)) * math.pi / 4, math.hypot(dx, dy)
        return [round(a[0] + length * math.cos(angle)), round(a[1] + length * math.sin(angle))]
    side = max(abs(dx), abs(dy))
    return [a[0] + (side if dx >= 0 else -side), a[1] + (side if dy >= 0 else -side)]


_widths = {}


def text_width(text, size):
    """How wide text is drawn. The desktop is asked once for each text, at 100 pixels (it takes
    whole sizes only): the width at another size is in proportion."""
    text = " ".join(text.split())  # as it is drawn: a picture's text has single spaces
    if text not in _widths:
        _widths[text] = wimp.measure_text(text, 100) / 100
    return max(1, _widths[text] * size)


def bounds(obj):
    """The box round an object: left, top, right, bottom."""
    if obj["kind"] == "group":
        boxes = [bounds(o) for o in obj["objects"]]
        return min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)
    if obj["kind"] == "text":
        (x, y), size = obj["points"][0], obj["size"]
        return x, y - size, x + text_width(obj["text"], size), y + size / 3
    xs, ys = [p[0] for p in obj["points"]], [p[1] for p in obj["points"]]
    return min(xs), min(ys), max(xs), max(ys)


def outline(obj):
    """The points along an object's edge, and whether the last joins back to the first. The
    canvas has lines and polygons only, so an ellipse is drawn as 48 short lines."""
    x1, y1, x2, y2 = bounds(obj)
    if obj["kind"] == "rect":
        return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], True
    if obj["kind"] == "ellipse":
        cx, cy, rx, ry = (x1 + x2) / 2, (y1 + y2) / 2, (x2 - x1) / 2, (y2 - y1) / 2
        return [[cx + rx * math.cos(i * math.pi / 24), cy + ry * math.sin(i * math.pi / 24)] for i in range(48)], True
    return obj["points"], False


def edges(points, closed):
    return list(zip(points, points[1:] + (points[:1] if closed else [])))


def distance(p, a, b):
    """How far the point p is from the line between a and b."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy) if dx or dy else 0
    t = max(0, min(1, t))
    return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)


def hit(obj, x, y):
    """Whether a point is on an object: on its edge, or inside it if it is filled."""
    if obj["kind"] == "group":
        return any(hit(o, x, y) for o in obj["objects"])
    if obj["kind"] == "text":
        x1, y1, x2, y2 = bounds(obj)
        return x1 <= x <= x2 and y1 <= y <= y2
    points, closed = outline(obj)
    if any(distance((x, y), a, b) <= obj["width"] / 2 + 4 for a, b in edges(points, closed)):
        return True
    # Inside, if a line from the point to the right crosses the edge an odd number of times.
    crossings = sum(1 for a, b in edges(points, True) if (a[1] > y) != (b[1] > y) and x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]))
    return bool(obj["fill"]) and crossings % 2 == 1


def paint(p, obj, dx, dy):
    """Adds an object to a picture, moved by (dx, dy)."""
    if obj["kind"] == "group":
        for o in obj["objects"]:
            paint(p, o, dx, dy)
        return
    if obj["kind"] == "text":
        x, y = obj["points"][0]
        return p.colour(obj["line"]).font(obj["size"]).text(x + dx, y + dy, obj["text"])
    points, closed = outline(obj)
    # A line of odd width is sharp when it runs through the middles of pixels.
    half = 0.5 if obj["width"] % 2 else 0
    points = [[round(x + dx + half, 1), round(y + dy + half, 1)] for x, y in points]
    if obj["fill"] and len(points) > 2:
        p.colour(obj["fill"]).poly(*[n for point in points for n in point])
    p.colour(obj["line"]).width(obj["width"])
    for a, b in edges(points, closed):
        p.line(*a, *b)


def load(path):
    """Reads a Draw file, taking nothing in it on trust."""
    def number(n):
        if isinstance(n, bool) or not isinstance(n, (int, float)) or not math.isfinite(n):
            raise ValueError
        return n

    def colour(c):
        if not isinstance(c, str) or not re.fullmatch("#[0-9a-fA-F]{6}", c):
            raise ValueError
        return c

    def read(o, depth=0):
        if o["kind"] == "group":
            if depth > 50 or not o["objects"]:
                raise ValueError
            return {"kind": "group", "objects": [read(part, depth + 1) for part in o["objects"]]}
        points = [[number(x), number(y)] for x, y in o["points"]]
        if o["kind"] not in ("line", "rect", "ellipse", "path", "text") or len(points) < (1 if o["kind"] in ("text", "path") else 2):
            raise ValueError
        return shape(o["kind"], points, colour(o["line"]), o["fill"] and colour(o["fill"]), max(1, min(64, int(number(o["width"])))),
                     str(o.get("text", "")), max(4, min(400, number(o.get("size", TEXT_SIZE)))))

    with open(path, encoding="utf-8") as f:
        text = f.read()
    try:
        return [read(o) for o in json.loads(text)["objects"]]
    except (KeyError, TypeError, ValueError, AttributeError):
        raise ValueError("it is not a Draw file") from None


def svg(objects, width, height):
    """The drawing as a standalone SVG file."""
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">']

    def add(o):
        if o["kind"] == "group":
            out.append("<g>")
            for part in o["objects"]:
                add(part)
            return out.append("</g>")
        x1, y1, x2, y2 = bounds(o)
        style = f'fill="{o["fill"] or "none"}" stroke="{o["line"]}" stroke-width="{o["width"]}" stroke-linecap="round" stroke-linejoin="round"'
        if o["kind"] == "line":
            (ax, ay), (bx, by) = o["points"][:2]
            out.append(f'<line x1="{ax}" y1="{ay}" x2="{bx}" y2="{by}" {style}/>')
        elif o["kind"] == "rect":
            out.append(f'<rect x="{x1}" y="{y1}" width="{x2 - x1}" height="{y2 - y1}" {style}/>')
        elif o["kind"] == "ellipse":
            out.append(f'<ellipse cx="{(x1 + x2) / 2}" cy="{(y1 + y2) / 2}" rx="{(x2 - x1) / 2}" ry="{(y2 - y1) / 2}" {style}/>')
        elif o["kind"] == "path":
            out.append(f'<polyline points="{" ".join(f"{x},{y}" for x, y in o["points"])}" {style}/>')
        else:
            x, y = o["points"][0]
            words = o["text"].replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            out.append(f'<text x="{x}" y="{y}" font-family="sans-serif" font-size="{o["size"]}" fill="{o["line"]}">{words}</text>')

    for o in objects:
        add(o)
    return "\n".join(out + ["</svg>", ""])


class Drawing:
    def __init__(self, app, path):
        self.app = app
        self.path = path
        self.objects = load(path) if path and os.path.exists(path) else []
        self.selected = []
        self.tool, self.line, self.fill, self.width, self.size = "Select", "#000000", None, 1, TEXT_SIZE
        self.modified, self.saved = False, json.dumps(self.objects)   # (saved: what the file holds)
        self.past, self.future = [], []   # the drawing as it was before each change, and before each undo
        self.making = None        # the object being drawn, while the button is held
        self.drag = None          # what a drag with the Select tool is doing: moving, sizing or selecting
        self.close_after_save = False
        self.view = (WIDTH, HEIGHT)
        self.scroll = (0, 0)      # where the part of the page seen starts (the tools are drawn there)
        self.extent = None
        self.window = wimp.create_canvas(self.path or "Untitled", WIDTH, HEIGHT)
        self.id = self.window.id()
        self.show_title()
        self.touch()

    def show_title(self):
        """The drawing's name; the Toolbox puts "* " in front while it has changes not saved."""
        self.app.tb.set_title(self.window, self.path or "Untitled")

    def set_modified(self, modified):
        """Whether it has changes not saved: while it has, closing it asks first, and so does Quit."""
        self.modified = modified
        self.app.tb.set_modified(self.window, modified, "dcs")

    def touch(self):
        """Something to show has changed: the window is drawn again once the events run out."""
        self.app.dirty.add(self)

    def changed(self):
        if not self.modified:
            self.set_modified(True)
        self.touch()

    def is_selected(self, obj):
        return any(obj is s for s in self.selected)

    # ---- Undo: the whole drawing is kept (as JSON, with what was selected) before each change ----

    def snapshot(self):
        return json.dumps([self.objects, [i for i, o in enumerate(self.objects) if self.is_selected(o)]])

    def checkpoint(self):
        """Call before changing the drawing, so that Undo can put it back."""
        self.past.append(self.snapshot())
        del self.past[:-UNDOS], self.future[:]

    def undo(self, redo=False):
        source, other = (self.future, self.past) if redo else (self.past, self.future)
        if source:
            other.append(self.snapshot())
            self.objects, chosen = json.loads(source.pop())
            self.selected = [self.objects[i] for i in chosen]
            self.making = self.drag = None
            # Back to what was saved, there is nothing to save.
            self.set_modified(json.dumps(self.objects) != self.saved)
            self.touch()

    def fit_page(self):
        """The window's work area: the page, or more where the drawing goes further."""
        right, bottom = PAGE
        for o in self.objects:
            x1, y1, x2, y2 = bounds(o)
            right, bottom = max(right, x2 + MARGIN), max(bottom, y2 + MARGIN)
        extent = (min(16384, STRIP + math.ceil(right)), min(16384, math.ceil(bottom)))
        if extent != self.extent:
            self.extent = extent
            self.window.set_extent(*extent)

    def draw(self):
        self.fit_page()
        sx, sy = self.scroll
        p = wimp.Picture().clear("#ffffff")
        for o in self.objects + ([self.making] if self.making else []):
            paint(p, o, STRIP, 0)
        # Each selected object has a box round it, with the handle that resizes it at the bottom right.
        p.colour("#dd0000").width(1)
        for o in self.selected:
            x1, y1, x2, y2 = (round(n) for n in bounds(o))
            p.box(x1 + STRIP - 3, y1 - 3, x2 - x1 + 6, y2 - y1 + 6).rect(x2 + STRIP, y2, 7, 7)
        if self.drag and self.drag["mode"] == "band":
            (x1, x2), (y1, y2) = (sorted(pair) for pair in zip(self.drag["from"], self.drag["at"]))
            p.colour("#888888").box(x1 + STRIP, y1, x2 - x1, y2 - y1)
        # The tools go on last, over anything that has been moved off the left of the drawing, at the left of what is seen.
        p.colour("#dddddd").rect(sx, sy, STRIP, max(self.view[1], CELL * len(TOOLS))).colour("#000000").width(1).line(sx + STRIP - 0.5, sy, sx + STRIP - 0.5, sy + self.view[1])
        for i, tool in enumerate(TOOLS):
            if tool == self.tool:
                p.colour("#ffffff").rect(sx + 3, sy + i * CELL + 2, STRIP - 7, CELL - 4).colour("#000000").width(2).box(sx + 3, sy + i * CELL + 2, STRIP - 7, CELL - 4)
            paint(p, GLYPHS[tool], sx, sy + i * CELL)
        p.draw_on(self.window)

    # ---- The mouse ----

    def pointer_down(self, x, y, ctrl=False, clicks=1):
        if x - self.scroll[0] < STRIP:
            if (y - self.scroll[1]) // CELL < len(TOOLS):
                self.set_tool(TOOLS[(y - self.scroll[1]) // CELL])
            return
        x -= STRIP
        if self.tool == "Select":
            # The handle of a selected object comes first, then the topmost object, then empty paper.
            handle = next((o for o in self.selected if max(abs(x - bounds(o)[2] - 3), abs(y - bounds(o)[3] - 3)) <= 5), None)
            found = next((o for o in reversed(self.objects) if hit(o, x, y)), None)
            if ctrl:
                # Ctrl-click adds one object to the selection, or takes it out.
                if found:
                    self.selected = [o for o in self.selected if o is not found] if self.is_selected(found) else self.selected + [found]
                return self.touch()
            if clicks == 2 and found and found["kind"] == "text":
                self.selected = [found]
                return self.edit_text()
            found = handle or found
            if found is None:
                self.selected = []
            elif not self.is_selected(found):
                self.selected = [found]
            self.drag = {"mode": "size" if handle else "move" if found else "band", "from": (x, y), "at": (x, y), "kept": False,
                         "handle": copy.deepcopy(handle), "before": copy.deepcopy(self.selected)}
        elif self.tool == "Text":
            self.app.box("Text", "Text:", "", ["Cancel", "OK"], lambda button, typed: self.add_text(x, y, typed) if button == 1 else None)
        else:
            self.making = shape(KINDS[self.tool], [[x, y], [x, y]], self.line, self.fill, self.width)
        self.touch()

    def pointer_move(self, x, y, shift=False):
        x -= STRIP
        if self.making:
            if self.making["kind"] == "path":
                self.making["points"].append([x, y])
            else:
                self.making["points"][1] = constrain(self.making["kind"], self.making["points"][0], [x, y]) if shift else [x, y]
            self.touch()
        elif self.drag and (x, y) != self.drag["at"]:
            drag = self.drag
            if drag["mode"] == "band":
                drag["at"] = (x, y)
                return self.touch()
            if not drag["kept"]:  # the first movement of a drag is the change to undo
                self.checkpoint()
                drag["kept"] = True
            if drag["mode"] == "move":
                for o in self.selected:
                    move(o, x - drag["at"][0], y - drag["at"][1])
            else:
                # The handle follows the pointer: every selected object is stretched as much as
                # the one it belongs to, each from its own top left, starting from how it was.
                x1, y1, x2, y2 = bounds(drag["handle"])
                sx = max(2, x2 - x1 + x - drag["from"][0]) / (x2 - x1) if x2 > x1 else 1
                sy = max(2, y2 - y1 + y - drag["from"][1]) / (y2 - y1) if y2 > y1 else 1
                if drag["handle"]["kind"] == "text":
                    sx = sy = max(sx, sy)
                for o, before in zip(self.selected, drag["before"]):
                    o.clear()
                    o.update(copy.deepcopy(before))
                    scale(o, *bounds(o)[:2], sx, sy)
            drag["at"] = (x, y)
            self.changed()

    def pointer_up(self):
        if self.making:
            x1, y1, x2, y2 = bounds(self.making)
            # A click without a drag draws nothing.
            if x2 - x1 + y2 - y1 >= 3:
                self.checkpoint()
                self.objects.append(self.making)
                self.changed()
            self.making = None
            self.touch()
        if self.drag and self.drag["mode"] == "band":
            # The box selects what lies wholly inside it (so a click on empty paper selects nothing).
            (x1, x2), (y1, y2) = (sorted(pair) for pair in zip(self.drag["from"], self.drag["at"]))
            self.selected = [o for o in self.objects if x1 <= bounds(o)[0] and y1 <= bounds(o)[1] and bounds(o)[2] <= x2 and bounds(o)[3] <= y2]
            self.touch()
        self.drag = None

    def add_text(self, x, y, words):
        if words.strip():
            self.checkpoint()
            self.objects.append(shape("text", [[x, y]], self.line, None, self.width, words.strip(), self.size))
            self.changed()

    def edit_text(self):
        """Asks for new words for the selected text."""
        if [o["kind"] for o in self.selected] != ["text"]:
            return
        obj = self.selected[0]

        def answer(button, typed):
            # (An undo since the box opened may have taken the object away.)
            if button == 1 and typed.strip() not in ("", obj["text"]) and any(o is obj for o in self.objects):
                self.checkpoint()
                obj["text"] = typed.strip()
                self.changed()

        self.app.box("Text", "Text:", obj["text"], ["Cancel", "OK"], answer)

    # ---- The menu's actions ----

    def set_tool(self, tool):
        self.tool = tool
        if tool != "Select":
            self.selected = []
        self.touch()

    def select(self, objects):
        self.selected = list(objects)
        if objects:
            self.tool = "Select"
        self.touch()

    def delete(self):
        if self.selected:
            self.checkpoint()
            self.objects = [o for o in self.objects if not self.is_selected(o)]
            self.selected = []
            self.changed()

    def restack(self, front):
        """Puts the selected objects in front of the others, or behind them."""
        if self.selected:
            self.checkpoint()
            rest, chosen = [o for o in self.objects if not self.is_selected(o)], [o for o in self.objects if self.is_selected(o)]
            self.objects = rest + chosen if front else chosen + rest
            self.changed()

    def group(self):
        """Makes one object of the selected ones, where the frontmost of them was."""
        if len(self.selected) > 1:
            self.checkpoint()
            rest, chosen = [o for o in self.objects if not self.is_selected(o)], [o for o in self.objects if self.is_selected(o)]
            at = max(i for i, o in enumerate(self.objects) if self.is_selected(o)) - len(chosen) + 1
            self.selected = [{"kind": "group", "objects": chosen}]
            self.objects = rest[:at] + self.selected + rest[at:]
            self.changed()

    def ungroup(self):
        """Puts the objects of each selected group back in the drawing, selected."""
        if any(o["kind"] == "group" for o in self.selected):
            self.checkpoint()
            chosen = self.selected
            self.selected = [part for o in chosen for part in (o["objects"] if o["kind"] == "group" else [o])]
            self.objects = [part for o in self.objects for part in (o["objects"] if o["kind"] == "group" and any(o is c for c in chosen) else [o])]
            self.changed()

    def set_style(self, **style):
        """Sets the line colour, fill colour, line width or text size: for what is selected (all
        through its groups), and for what is drawn next."""
        for name, value in style.items():
            setattr(self, name, value)
        if self.selected:
            self.checkpoint()
            for leaf in [leaf for o in self.selected for leaf in leaves(o)]:
                leaf.update({name: value for name, value in style.items() if name in leaf})
            self.changed()

    # ---- Saving and closing, as Edit does them ----

    def save(self, path, kind="draw"):
        """Writes the drawing to `path`. False (with a box saying why) if that fails."""
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.write(svg(self.objects, self.view[0] - STRIP, self.view[1]) if kind == "svg" else json.dumps({"ossys-draw": 1, "objects": self.objects}) + "\n")
        except OSError as e:
            self.app.message(f"Could not save '{path}': {e.strerror}.")
            return False
        if kind == "draw":  # an SVG file is a copy: the drawing stays where it was
            self.path = path
            self.saved = json.dumps(self.objects)
            self.show_title()
            self.set_modified(False)
        return True

    def save_boxes_for(self):
        """The save boxes (the Res file's SaveAs objects) for this drawing: the names they offer, where a name alone goes."""
        name = self.path or "Drawing.draw"
        for kind, file in (("draw", name), ("svg", os.path.splitext(name)[0] + ".svg")):
            self.app.tb.set("save-" + kind, "file", file)
            self.app.tb.set("save-" + kind, "path", self.path or "")

    def save_as(self, kind="draw", close_after=False):
        """Opens the save box. It shows where the drawing lives, if anywhere, so OK saves it back there."""
        self.app.close_save_box()
        self.save_boxes_for()
        self.close_after_save = close_after
        self.app.tb.show("save-" + kind)
        self.app.saving = self

    def save_now(self):
        """Ctrl-S: back to the drawing's file, or the save box for one that has none or whose file cannot be written."""
        # (A file not there, or no longer, is made.)
        if self.path and (os.access(self.path, os.W_OK) or not os.path.lexists(self.path)):
            self.save(self.path)
        else:
            self.save_as()

    def saved_to(self, path, kind):
        """`path` (whole) is where to save, from a save box or the menu's save field."""
        if self.save(path, kind) and kind == "draw" and self.close_after_save:
            self.close()
        self.close_after_save = False

    def ask_to_close(self):
        if not self.modified:
            return self.close()
        self.app.tb.ask("dcs", self.window, f"'{os.path.basename(self.path or 'Untitled')}' has changes that are not saved.", "close")

    def answered(self, action):
        """The answer to Discard, Cancel or Save."""
        if action == "discard":
            self.close()
        elif action == "save":
            if self.path:
                if self.save(self.path):
                    self.close()
            else:
                self.save_as(close_after=True)

    def close(self):
        self.gone()
        self.window.close()

    def gone(self):
        """Its window is closing, or has closed: what is its own goes with it."""
        if self.app.saving is self:
            self.app.close_save_box()
        self.app.tb.set_modified(self.window, False)
        self.app.drawings.pop(self.id, None)
        self.app.dirty.discard(self)


class Draw:
    def __init__(self):
        self.drawings = {}
        self.boxes = {}
        self.saving = None        # the drawing the save box is up for (there is one at a time)
        self.dirty = set()        # the drawings whose windows need drawing again
        # Its objects; the icon (on the right, with the running tasks) is made as the file is loaded.
        self.tb = toolbox.load(os.path.join(os.path.dirname(os.path.abspath(__file__)), "Res"))
        # Draw files opened from now on come here, instead of starting another Draw.
        self.claim = wimp.claim_files(["draw"])

    def open(self, path):
        """Opens a file (or a new drawing) in a window. Says so in a box if it cannot."""
        try:
            doc = Drawing(self, path or None)
        except (OSError, ValueError) as e:
            reason = e.strerror if isinstance(e, OSError) and e.strerror else str(e)
            return self.message(f"Could not open '{path}': {reason}.")
        self.drawings[doc.id] = doc

    def box(self, title, message, field, buttons, answer):
        """A box that asks for words (a box with a field is not one of the Toolbox's classes)."""
        box = wimp.create_box(title, message, field, buttons)
        self.boxes[box.id()] = (box, answer)

    def message(self, text):
        self.tb.say(text)

    def close_save_box(self):
        self.tb.hide("save-draw")
        self.tb.hide("save-svg")
        self.saving = None

    def drawing_menu(self, doc):
        """The menu over a drawing, set out as RISC OS's Draw set its out (the Res file's "menu"), its
        ticks and greyed entries as the drawing has them."""
        tb, none = self.tb, not doc.selected
        tb.set("fileinfo", "file", doc.path or "<untitled>")
        tb.set("fileinfo", "modified", doc.modified)
        tb.entry("misc", "undo", greyed=not doc.past)
        tb.entry("misc", "redo", greyed=not doc.future)
        doc.save_boxes_for()
        tb.entry("select", "all", greyed=not doc.objects)
        for entry in ("clear", "delete", "front", "back"):
            tb.entry("select", entry, greyed=none)
        tb.entry("select", "group", greyed=len(doc.selected) < 2)
        tb.entry("select", "ungroup", greyed=not any(o["kind"] == "group" for o in doc.selected))
        tb.entry("select", "text", greyed=[o["kind"] for o in doc.selected] != ["text"])
        for name, colour in COLOURS:
            tb.entry("line-colour", name.lower(), ticked=doc.line == colour)
        for name, colour in [("None", None)] + COLOURS:
            tb.entry("fill-colour", name.lower(), ticked=doc.fill == colour)
        for n in WIDTHS:
            tb.entry("line-width", str(n), ticked=doc.width == n)
        for n in SIZES:
            tb.entry("text-size", str(n), ticked=doc.size == n)
        for tool in TOOLS:
            tb.entry("enter", tool.lower(), ticked=doc.tool == tool)
        tb.show_menu("menu", doc.window)

    def named(self, e):
        """An event the Res file names."""
        if e.name == "new":
            return self.open(None)
        if e.name == "quit.quit":
            raise SystemExit(0)
        wid = e.window if e.window is None or isinstance(e.window, int) else e.window.id()
        if e.name.startswith("dcs."):
            doc = self.drawings.get(wid)
            return doc and doc.answered(e.name[4:])
        if e.name in ("save-draw", "save-svg"):
            # From the menu's save field (for the drawing it was over), or from the save box.
            doc = self.drawings.get(wid) if wid is not None else self.saving
            if wid is not None and doc:
                doc.close_after_save = False
            elif wid is None:
                self.saving = None
            return doc and doc.saved_to(e.value, e.name[5:])
        doc = self.drawings.get(wid)
        if doc is None:
            return
        colours = {name.lower(): colour for name, colour in [("None", None)] + COLOURS}
        actions = {"undo": doc.undo, "redo": lambda: doc.undo(True), "select-all": lambda: doc.select(doc.objects), "clear": lambda: doc.select([]),
                   "delete": doc.delete, "to-front": lambda: doc.restack(True), "to-back": lambda: doc.restack(False), "group": doc.group,
                   "ungroup": doc.ungroup, "edit-text": doc.edit_text, "line": lambda: doc.set_style(line=colours[e.component]),
                   "fill": lambda: doc.set_style(fill=colours[e.component]), "width": lambda: doc.set_style(width=int(e.component)),
                   "size": lambda: doc.set_style(size=int(e.component)), "tool": lambda: doc.set_tool(e.component.capitalize())}
        actions.get(e.name, lambda: None)()

    def run(self):
        while True:
            # With something to draw, only look for an event: when there is none, draw. So a
            # drag that sends many movements is drawn once, where it has got to.
            event = wimp.poll(0 if self.dirty else -1)
            kind, target = event["kind"], event["target"]
            doc = self.drawings.get(target)
            if kind == "none":
                for d in self.dirty:
                    d.draw()
                self.dirty.clear()
                continue
            # Closing a drawing asks (naming it) only if it has changes not saved; its menu is set as it stands.
            if kind == "close-request" and doc:
                doc.ask_to_close()
                continue
            if kind == "pointer-down" and doc and event["button"] == 2:
                self.drawing_menu(doc)
                continue
            e = self.tb.event(event)
            if e is None:
                continue
            if e.name:
                self.named(e)
                for d in self.drawings.values():
                    d.touch()
            elif kind == "file-offered":
                self.open(event["text"])
            elif kind == "window-closed":
                # A window went without our doing: a box closed by the user, or a drawing closed
                # (with nothing to save, or over our head because we were too slow to answer).
                if doc:
                    doc.gone()
                self.boxes.pop(target, None)
            elif kind == "pointer-down" and doc:
                doc.pointer_down(event["x"], event["y"], event["text"] == "ctrl", event["index"])
            elif kind == "pointer-move" and doc and event["button"] == 1:
                doc.pointer_move(event["x"], event["y"], event["shift"])
            elif kind == "pointer-up" and doc:
                doc.pointer_up()
            elif kind == "window-resized" and doc:
                doc.view = (event["x"], event["y"])
                doc.touch()
            elif kind == "window-scrolled" and doc:
                doc.scroll = (event["x"], event["y"])
                doc.touch()
            elif kind == "key-press" and doc:
                # The keys are RISC OS Draw's, as the menu shows them.
                keys = {"F3": doc.save_as, "Ctrl+s": doc.save_now, "F8": doc.undo, "F9": lambda: doc.undo(True), "Delete": doc.delete, "Backspace": doc.delete,
                        "Ctrl+a": lambda: doc.select(doc.objects), "Ctrl+z": lambda: doc.select([]), "Ctrl+x": doc.delete,
                        "Ctrl+f": lambda: doc.restack(True), "Ctrl+b": lambda: doc.restack(False), "Ctrl+g": doc.group,
                        "Ctrl+u": doc.ungroup, "Ctrl+e": doc.edit_text}
                keys.get(event["text"], lambda: None)()
            elif kind == "box-choice" and target in self.boxes:
                _, answer = self.boxes.pop(target)
                answer(event["index"], event["text"])


def main(argv=None):
    argv = sys.argv if argv is None else argv
    path = os.path.abspath(argv[1]) if len(argv) > 1 else ""
    # If Draw is already running, it takes the file and this one has nothing to do.
    if wimp.offer_file(path, "draw"):
        return
    app = Draw()
    app.open(path)
    app.run()


if __name__ == "__main__":
    main()
