"""The line Angus's command (angus) is typed at: a field of several lines held at the bottom of a terminal, with a line above it that says what
Angus is doing; and the text that goes above both, which is the terminal's own from then on, its scrollback and its wrapping among it."""

import re
import unicodedata

import anguslib as a

KEYS = re.compile(r"\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|\x1b[\r\n]|\x1b[\x20-\x7e]|\x1b|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f]+")
NAMES = {"\r": "send", "\n": "newline", "\x1b\r": "newline", "\x1b\n": "newline", "\x7f": "back", "\x08": "back", "\x1b[3~": "delete", "\x04": "end", "\x03": "stop", "\x1b": "escape", "\x1a": "suspend", "\x0c": "redraw",
         "A": "up", "B": "down", "C": "right", "D": "left", "H": "home", "F": "last", "\x01": "home", "\x05": "last", "\x02": "left", "\x06": "right", "\x10": "up", "\x0e": "down",
         "\x1b[1~": "home", "\x1b[4~": "last", "\x15": "cut", "\x0b": "rest", "\x17": "word", "\x1b\x7f": "word", "\x1bb": "word-left", "\x1bf": "word-right", "\x1b[1;5D": "word-left", "\x1b[1;5C": "word-right", "\x1b[1;3D": "word-left", "\x1b[1;3C": "word-right"}
PROMPT = "> "
BOLD, DIM, PLAIN = "\x1b[1m", "\x1b[2m", "\x1b[0m"


def keys(text):
    """What was typed, piece by piece: ("", words) or (a key's name, ""). A key that means nothing here is left out."""
    for k in KEYS.findall(text):
        if k[0] >= " " and k[0] != "\x7f":
            yield "", k
        elif name := NAMES.get(k) or (NAMES.get(k[2]) if len(k) == 3 and k[1] in "[O" else None):
            yield name, ""


def wide(c):
    """The cells a character takes."""
    return 0 if unicodedata.combining(c) or unicodedata.category(c) in ("Mn", "Me", "Cf") else 2 if unicodedata.east_asian_width(c) in "WF" else 1


def rows(text, width):
    """`text` in rows of `width` cells at most: [(where in the text it begins, the row)]. Broken at a space where there is one."""
    out, at = [], 0
    for line in text.split("\n"):
        start = cells = 0
        gap = -1
        for i, c in enumerate(line):
            if cells + wide(c) > width:
                cut = gap if gap > start else i
                out.append((at + start, line[start:cut]))
                start, cells = cut, sum(map(wide, line[cut:i]))
                gap = -1
            cells += wide(c)
            if c == " ":
                gap = i + 1
        out.append((at + start, line[start:]))
        at += len(line) + 1
    return out


class Field:
    """What is being written. `pasted`: something in it was not typed; it is so until the field is empty."""

    def __init__(self):
        self.text, self.at, self.pasted, self.past, self.back, self.kept = "", 0, False, [], 0, ("", False)

    def put(self, words, pasted=False):
        words = a.show(words.replace("\r\n", "\n").replace("\r", "\n")).replace("\t", "    ")
        if words:
            self.text, self.at, self.pasted = self.text[:self.at] + words + self.text[self.at:], self.at + len(words), self.pasted or pasted

    def cut(self, start, end):
        self.text, self.at = self.text[:start] + self.text[end:], start
        self.pasted = self.pasted and bool(self.text)

    def empty(self):
        """What was written, and whether any of it was pasted: it is gone from the field, and among those the up arrow brings back."""
        said = (self.text, self.pasted)
        if self.text.strip() and (not self.past or self.past[-1] != said):
            self.past.append(said)
        self.text, self.at, self.pasted, self.back = "", 0, False, 0
        return said

    def earlier(self, by):
        if not 0 <= self.back + by <= len(self.past):
            return
        if self.back == 0:
            self.kept = (self.text, self.pasted)
        self.back += by
        self.text, self.pasted = self.past[-self.back] if self.back else self.kept
        self.at = len(self.text)

    def key(self, name, width):
        """A key that moves in the text or changes it."""
        start = self.text.rfind("\n", 0, self.at) + 1
        end = self.text.find("\n", self.at)
        end = len(self.text) if end < 0 else end
        left = self.at - len(re.search(r"\S*\s*$", self.text[:self.at])[0])
        if name == "newline":
            self.put("\n")
        elif name == "back" and self.at:
            self.cut(self.at - 1, self.at)
        elif name == "delete" or name == "end":
            self.cut(self.at, self.at + 1)
        elif name in ("left", "right"):
            self.at = min(len(self.text), max(0, self.at + (1 if name == "right" else -1)))
        elif name == "home":
            self.at = start
        elif name == "last":
            self.at = end
        elif name == "cut":
            self.cut(start, self.at)
        elif name == "rest":
            self.cut(self.at, end)
        elif name == "word":
            self.cut(left, self.at)
        elif name == "word-left":
            self.at = left
        elif name == "word-right":
            self.at += len(re.match(r"\s*\S*", self.text[self.at:])[0])
        elif name in ("up", "down"):
            shown = rows(self.text, width)
            row, col = self.where(shown)
            to = row + (1 if name == "down" else -1)
            if 0 <= to < len(shown):
                begin, line = shown[to]
                self.at = begin + min(col, len(line) - (1 if to + 1 < len(shown) and shown[to + 1][0] == begin + len(line) else 0))
            else:
                self.earlier(1 if name == "up" else -1)

    def where(self, shown):
        """(row, characters into it) of the cursor."""
        row = max(i for i, (begin, _) in enumerate(shown) if begin <= self.at)
        return row, self.at - shown[row][0]


class Screen:
    """The bottom of the terminal. `write` puts bytes on it, `size` gives (columns, rows) as they are now."""

    def __init__(self, write, size):
        self.write, self.size, self.field = write, size, Field()
        self.drawn, self.on, self.coming, self.status = [], 0, "", ""     # (the rows drawn, by their cells, and the one the cursor is on)
        self.col = 0

    def width(self):
        return max(4, self.size()[0] - 1)

    def begin(self):
        """From the bottom of the terminal: what was on it goes up into the scrollback."""
        self.write(("\n" * max(0, self.size()[1] - 1)).encode())
        self.draw()

    def erase(self):
        """The codes that take away what was drawn, as the terminal wraps it now if it was made narrower."""
        if not self.drawn:
            return ""
        cols = max(1, self.size()[0])
        up = sum(max(1, -(-n // cols)) for n in self.drawn[:self.on]) + min(self.col, max(0, self.drawn[self.on] - 1)) // cols
        self.drawn = []
        return (f"\x1b[{up}A" if up else "") + "\r\x1b[J"

    def draw(self, above=None):
        """Draws the field again, with `above`, whole lines of text with the terminal's codes in them, put before it for good."""
        width, height = self.width(), self.size()[1]
        out = [self.erase(), "".join(line + "\r\n" for line in above.split("\n")) if above is not None else ""]
        shown = rows(self.field.text, max(2, width - len(PROMPT)))
        row, col = self.field.where(shown)
        most = max(1, height // 3)
        first = max(0, min(row - most // 2, len(shown) - most))
        lines = [(line, "") for _, line in rows(self.coming, width)[-max(1, height - most - 2):]] if self.coming else []
        # (Empty when there is nothing to say, so that the field stays where it is and apart from the answer.)
        lines.append((a.one_line(self.status, max(2, width // 2 if any(wide(c) > 1 for c in self.status) else width)), DIM))
        top = len(lines)
        lines += [((PROMPT if i == 0 else " " * len(PROMPT)) + line, "") for i, (_, line) in enumerate(shown)][first:first + most]
        out.append("\r\n".join(look + line + (PLAIN if look else "") for line, look in lines))
        self.drawn, self.on = [sum(map(wide, line)) for line, _ in lines], top + row - first
        self.col = len(PROMPT) + sum(map(wide, shown[row][1][:col]))
        down = len(lines) - 1 - self.on
        out.append((f"\x1b[{down}A" if down else "") + f"\r\x1b[{self.col}C")
        self.write("".join(out).encode("utf-8", "replace"))

    def end(self):
        self.write(self.erase().encode())


class Dress:
    """An answer's lines for a terminal: headings and strong words bold, code set in, the rest as it was written. All of the text is a model's, and is
    cleaned first: a code in it could change the terminal, or make it answer. (An object for each answer, since code goes on from piece to piece.)"""

    def __init__(self):
        self.code = False

    def __call__(self, text):
        return "\n".join(line for line in map(self.line, a.show(text).split("\n")) if line is not None)

    def line(self, line):
        if line.lstrip().startswith("```"):
            self.code = not self.code
            return None
        if self.code:
            return "    " + line
        if head := re.match(r"#{1,6} +(.*)$", line):
            return f"{BOLD}{head[1].strip('# ')}{PLAIN}"
        return re.sub(r"\*\*([^*\n]+)\*\*", lambda m: f"{BOLD}{m[1]}{PLAIN}", line)
