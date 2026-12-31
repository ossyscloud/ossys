"""The words of an office document, for Angus (ADR 0185): angus-read.py <file> <most characters>

Run by /usr/libexec/angus-read, confined, as the file may be hostile. Written out: a line of JSON, then the text, in UTF-8. The line has
"kind" (text, spreadsheet, slides), "cut" (there was more), and "count" and "given" of sheets or slides; or "error": password, unknown, large or broken.

The document's XML is read as it streams by expat. A document type declaration ends the reading, so no entity is ever defined, inside
the file or out of it. Nothing is unpacked to a file, and no more is unpacked than gives the text that may be given.
"""

import json
import re
import sys
import zipfile
from datetime import datetime, timedelta
from xml.parsers import expat

UNPACKED_MOST = 64_000_000      # bytes of XML that are read, in all
PARTS_MOST = 20_000             # names in the archive
STRINGS_MOST = 16_000_000       # characters of a workbook's shared strings that are kept
REPEAT_MOST = 50                # times an OpenDocument cell or row that says it is repeated is written


class Bad(Exception):
    pass


class Enough(Exception):
    """As much as may be given has been."""


class Book:
    def __init__(self, path, most):
        try:
            self.zip = zipfile.ZipFile(path)
        except (zipfile.BadZipFile, OSError, ValueError, NotImplementedError):
            raise Bad("broken") from None
        self.names, self.left, self.most, self.out, self.size = {i.filename: i for i in self.zip.infolist()}, UNPACKED_MOST, most, [], 0
        if len(self.names) > PARTS_MOST:
            raise Bad("large")

    def put(self, text):
        self.out.append(text[:self.most + 1 - self.size])
        self.size += len(text)
        if self.size > self.most:
            raise Enough

    def read(self, name, start, end=None, words=None):
        """Reads one part of the document: `start(tag, attributes)`, `end(tag)` and `words(text)`, tags and attributes without their namespaces
        (of r:id and id, the first is given: it is the one that names a part)."""
        info = self.names.get(name)
        if info is None:
            return False
        if info.flag_bits & 1:
            raise Bad("password")

        def refuse(*_):
            raise Bad("broken")

        def bare(tag):
            return tag.rpartition(":")[2]
        p = expat.ParserCreate()
        p.buffer_text = True
        p.StartDoctypeDeclHandler = p.EntityDeclHandler = p.ExternalEntityRefHandler = refuse
        p.StartElementHandler = lambda tag, given: start(bare(tag), {bare(k): v for k, v in sorted(given.items(), key=lambda a: ":" in a[0])})
        if end:
            p.EndElementHandler = lambda tag: end(bare(tag))
        if words:
            p.CharacterDataHandler = words
        try:
            with self.zip.open(info) as f:
                while piece := f.read(65536):
                    self.left -= len(piece)
                    if self.left < 0:
                        raise Bad("large")
                    p.Parse(piece)
                p.Parse(b"", True)
        except (expat.ExpatError, zipfile.BadZipFile, EOFError, OSError, ValueError, NotImplementedError, RuntimeError, zipfile.zlib.error):
            raise Bad("broken") from None
        return True

    def links(self, name):
        """{id: the part it names} of a part's relationships."""
        folder, _, last = name.rpartition("/")
        found = {}

        def start(tag, given):
            if tag == "Relationship" and given.get("TargetMode") != "External" and "Id" in given:
                to = given.get("Target", "")
                parts = [] if to.startswith("/") else folder.split("/")
                for p in to.split("/"):
                    parts = parts[:-1] if p == ".." else parts if p in ("", ".") else [*parts, p]
                found[given["Id"]] = "/".join(parts)
        self.read(f"{folder}/_rels/{last}.rels", start)
        return found


class Table:
    """The cells of a table being read, written a row to a line. (One within a cell is part of the cell's words.)"""

    def __init__(self, book):
        self.book, self.deep, self.cell, self.row = book, 0, None, None

    def add(self, text):
        """Words of the document: in the cell, or below what was written."""
        if self.cell is not None:
            self.cell.append(text)
        else:
            self.book.put(text)

    def start(self, tag, rows, cells):
        if tag in rows and self.cell is None:
            self.row = []
        elif tag in cells and self.row is not None:
            self.deep += 1
            if self.deep == 1:
                self.cell = []

    def end(self, tag, rows, cells):
        if tag in cells and self.deep:
            self.deep -= 1
            if not self.deep:
                self.row.append(" ".join("".join(self.cell).split()))
                self.cell = None
        elif tag in rows and self.row is not None and self.cell is None:
            self.book.put("| " + " | ".join(self.row) + " |\n" if any(self.row) else "")
            self.row = None


# ---- Microsoft's formats ----

def word(book):
    table, state = Table(book), {"in": False, "gone": 0}
    # (What was deleted with changes tracked is delText, not t; what was moved away is in moveFrom. A shape's words come twice, once for old programs.)
    away = ("moveFrom", "Fallback")

    def start(tag, given):
        state["gone"] += tag in away
        state["in"] = tag == "t"
        table.start(tag, ("tr",), ("tc",))
        if tag in ("tab", "br", "cr") and not state["gone"] and "pos" not in given:
            table.add("\t" if tag == "tab" else "\n")

    def end(tag):
        state["gone"] -= tag in away
        state["in"] = False
        if tag == "p":
            table.add("\n")
        table.end(tag, ("tr",), ("tc",))

    def words(text):
        if state["in"] and not state["gone"]:
            table.add(text)
    book.read("word/document.xml", start, end, words)
    for part, title in (("word/footnotes.xml", "Footnotes"), ("word/endnotes.xml", "Endnotes")):
        if part in book.names:
            book.put(f"\n[{title}]\n")
            book.read(part, start, end, words)
    return {"kind": "text"}


def slides(book):
    main, ids, given = "ppt/presentation.xml", [], 0
    book.read(main, lambda tag, given: ids.append(given.get("id", "")) if tag == "sldId" else None)
    links = book.links(main)

    def one(part):
        table, state = Table(book), {"in": False}

        def start(tag, _):
            state["in"] = tag == "t"
            table.start(tag, ("tr",), ("tc",))
            if tag == "br":
                table.add("\n")

        def end(tag):
            state["in"] = False
            if tag == "p":
                table.add("\n")
            table.end(tag, ("tr",), ("tc",))
        book.read(part, start, end, lambda text: table.add(text) if state["in"] else None)
    try:
        for n, i in enumerate(ids, 1):
            book.put(f"\n[Slide {n}]\n")
            given = n
            one(links.get(i, ""))
    except Enough:
        return {"kind": "slides", "count": len(ids), "given": given, "cut": True}
    return {"kind": "slides", "count": len(ids), "given": given}


DATES = {14, 15, 16, 17, 22, *range(27, 32), *range(34, 37), *range(50, 59)}
TIMES = {18, 19, 20, 21, 32, 33, 45, 46, 47}


def sheets(book):
    main, listed, base = "xl/workbook.xml", [], [datetime(1899, 12, 30)]

    def head(tag, given):
        if tag == "sheet":
            listed.append((given.get("name", ""), given.get("state", "visible"), given.get("id", "")))
        elif tag == "workbookPr" and given.get("date1904") in ("1", "true"):
            base[0] = datetime(1904, 1, 1)
    book.read(main, head)
    links = book.links(main)

    strings, size, piece, on, guide = [], [0], [], [False], [False]

    def s_start(tag, _):
        if tag == "si":
            piece.clear()
        guide[0] = guide[0] or tag == "rPh"     # (how a word is said, above it: not the cell's)
        on[0] = tag == "t" and not guide[0]

    def s_end(tag):
        on[0] = False
        guide[0] = guide[0] and tag != "rPh"
        if tag == "si":
            strings.append("".join(piece))
            size[0] += len(strings[-1]) + 8
            if size[0] > STRINGS_MOST:
                raise Bad("large")
    book.read("xl/sharedStrings.xml", s_start, s_end, lambda t: piece.append(t) if on[0] else None)

    formats, styles, within = {}, [], [False]

    def f_start(tag, given):
        number = given.get("numFmtId", "")
        if tag == "numFmt" and number.isdecimal():
            code = re.sub(r'"[^"]*"|\\.|\[[^\]]*\]', "", given.get("formatCode", "")).lower()
            formats[int(number)] = "date" if re.search("[yd]", code) else "time" if re.search("[hs]", code) else ""
        elif tag == "cellXfs":
            within[0] = True
        elif tag == "xf" and within[0] and len(styles) < 100_000:
            styles.append(int(number) if number.isdecimal() else 0)
    book.read("xl/styles.xml", f_start, lambda tag: within.__setitem__(0, within[0] and tag != "cellXfs"))

    def value(kind, style, text):
        if kind == "s":
            return strings[int(text)] if text.isdecimal() and int(text) < len(strings) else ""
        if kind == "b":
            return {"1": "TRUE", "0": "FALSE"}.get(text, text)
        if kind in ("str", "e", "inlineStr", "d") or not text:
            return text
        number = styles[style] if style < len(styles) else 0
        shape = formats.get(number) or ("date" if number in DATES else "time" if number in TIMES else "")
        try:
            if shape:
                at = base[0] + timedelta(days=round(float(text) * 86400) / 86400)
                return at.strftime("%H:%M:%S") if shape == "time" else at.strftime("%Y-%m-%d" if at.time() == datetime.min.time() else "%Y-%m-%d %H:%M")
        except (ValueError, OverflowError):
            pass
        return text

    def one(part):
        row, cell, state = [], [], {"kind": "", "style": 0, "in": False, "at": 0}

        def start(tag, given):
            if tag == "row":
                row.clear()
            elif tag == "c":
                m = re.match("[A-Z]{1,3}", given.get("r", ""))
                state.update(kind=given.get("t", ""), style=int(given["s"]) if given.get("s", "").isdecimal() else 0,
                             at=sum((ord(ch) - 64) * 26 ** i for i, ch in enumerate(reversed(m[0]))) if m else len(row) + 1)
                cell.clear()
            state["in"] = tag in ("v", "t")

        def end(tag):
            state["in"] = False
            if tag == "c":
                said = " ".join(value(state["kind"], state["style"], "".join(cell)).split())
                if said:
                    # (A gap is kept, so that columns can be told apart; not one of thousands.)
                    row.extend([""] * min(REPEAT_MOST, state["at"] - 1 - len(row)))
                    row.append(said)
            elif tag == "row" and row:
                book.put("| " + " | ".join(row) + " |\n")
        book.read(part, start, end, lambda t: cell.append(t) if state["in"] else None)
    given = 0
    try:
        for n, (name, shown, i) in enumerate(listed, 1):
            book.put(f"\n[Sheet {n}: {name}{'' if shown == 'visible' else ', hidden'}]\n")
            given = n
            one(links.get(i, ""))
    except Enough:
        return {"kind": "spreadsheet", "count": len(listed), "given": given, "cut": True}
    return {"kind": "spreadsheet", "count": len(listed), "given": given}


# ---- OpenDocument ----

def opendocument(book):
    """A text, a spreadsheet or slides: content.xml has all of it, in order."""
    away = ("tracked-changes", "annotation", "notes", "forms")
    state = {"body": False, "kind": "", "para": 0, "gone": 0, "count": 0, "given": 0, "full": False}
    row, cell, saw = [], [], {"rows": 1, "cells": 1, "value": "", "in": False}
    table = Table(book)
    rows, cells = ("table-row",), ("table-cell", "covered-table-cell")

    def many(given, name):
        n = given.get(name, "1")
        return int(n) if n.isdecimal() and len(n) < 10 else 1

    def add(text):
        if state["full"]:
            return
        try:
            if state["kind"] == "spreadsheet":
                cell.append(text)
            else:
                table.add(text)
        except Enough:
            state["full"] = True

    def put(text):
        if not state["full"]:
            try:
                book.put(text)
            except Enough:
                state["full"] = True

    def start(tag, given):
        if tag in away:
            state["gone"] += 1
        if state["gone"]:
            return
        if not state["kind"]:
            if state["body"] and tag in ("text", "spreadsheet", "presentation"):
                state["kind"] = tag
            state["body"] = state["body"] or tag == "body"
            return
        if tag == "table" and state["kind"] == "spreadsheet":
            state["count"] += 1
            put(f"\n[Sheet {state['count']}: {given.get('name', '')}]\n")
            state["given"] = state["given"] if state["full"] else state["count"]
        elif tag == "page" and state["kind"] == "presentation":
            state["count"] += 1
            put(f"\n[Slide {state['count']}]\n")
            state["given"] = state["given"] if state["full"] else state["count"]
        elif state["kind"] == "spreadsheet" and tag in rows:
            row.clear()
            saw["rows"] = many(given, "number-rows-repeated")
        elif state["kind"] == "spreadsheet" and tag in cells:
            cell.clear()
            saw.update(cells=many(given, "number-columns-repeated"), value=given.get("date-value") or "")
        elif tag in ("p", "h"):
            state["para"] += 1
            if state["kind"] == "spreadsheet" and cell:
                add(" ")
        elif tag == "s":
            add(" " * min(REPEAT_MOST, many(given, "c")))
        elif tag in ("tab", "line-break"):
            add("\t" if tag == "tab" else "\n")
        if state["kind"] != "spreadsheet":
            table.start(tag, rows, cells)

    def end(tag):
        if state["gone"]:
            state["gone"] -= tag in away
            return
        if not state["kind"]:
            return
        if tag in ("p", "h"):
            state["para"] = max(0, state["para"] - 1)
            if state["kind"] != "spreadsheet":
                add("\n")
        if state["kind"] != "spreadsheet":
            if not state["full"]:
                try:
                    table.end(tag, rows, cells)
                except Enough:
                    state["full"] = True
        elif tag in cells:
            said = " ".join("".join(cell).split()) or saw["value"]
            row.extend([said] * min(REPEAT_MOST, saw["cells"]))
            cell.clear()
        elif tag in rows:
            while row and not row[-1]:
                row.pop()
            for _ in range(min(REPEAT_MOST, saw["rows"]) if row else 0):
                put("| " + " | ".join(row) + " |\n")

    def words(text):
        if state["para"] and not state["gone"]:
            add(text)
    # (Read to its end, so that the sheets and slides there are can be counted; what is past the limit is only passed over.)
    book.read("content.xml", start, end, words)
    if not state["kind"]:
        raise Bad("unknown")
    said = {"kind": {"presentation": "slides"}.get(state["kind"], state["kind"]), "cut": state["full"]}
    return said if said["kind"] == "text" else {**said, "count": state["count"], "given": state["given"]}


def main(path, most):
    said, book = {}, None
    try:
        book = Book(path, most)
        which = next((read for part, read in (("word/document.xml", word), ("xl/workbook.xml", sheets), ("ppt/presentation.xml", slides), ("content.xml", opendocument)) if part in book.names), None)
        if which is None:
            raise Bad("password" if "EncryptedPackage" in book.names else "unknown")
        try:
            said = which(book)
        except Enough:
            said = {"kind": "text", "cut": True}
    except Bad as e:
        said, book = {"error": str(e)}, None
    except (RecursionError, MemoryError, ValueError, KeyError, IndexError):
        said, book = {"error": "broken"}, None
    text = "".join(book.out)[:most] if book else ""
    sys.stdout.buffer.write(json.dumps(said).encode() + b"\n" + text.encode("utf-8", "replace"))


main(sys.argv[1], int(sys.argv[2]))
