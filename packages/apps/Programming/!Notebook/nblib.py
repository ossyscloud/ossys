"""nblib: what !Notebook does that needs no window.

  * Notebooks as files: nbformat 4, read and written as Jupyter's own nbformat package writes them
    (load, dump, check), so a notebook saved here opens there and one from there is not disturbed.
  * What a kernel says turned into a cell's outputs (add_output).
  * The page a notebook's window shows (render), and the ONLY ways anything from a notebook reaches
    it: esc() for text, clean_html() for an output that is HTML (an allow-list of elements, no
    attribute but a table cell's span and a picture that is a data: URL of a PNG, JPEG or GIF),
    markdown() for a text cell (built from escaped text), and picture() for an image output.
    A notebook from someone else is not trusted, and neither is any output saved in it: nothing
    of it can run script or fetch anything when it is shown. Links are numbers the application
    made, never text from the notebook.
  * Mathematics as pictures (Formulas): LaTeX in a text cell ($...$) or a text/latex output drawn by matplotlib's
    mathtext, which runs no TeX and nothing from the notebook; what it cannot read is shown as its source.
  * The kernel's process and its messages (Kernel): kernel.py beside this file, over two pipes.

It runs by itself: `python nblib.py notebook.ipynb` prints the page for a notebook, and
`python nblib.py --run notebook.ipynb` runs its cells in a kernel and writes it back.
"""

import base64
import hashlib
import html
import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
KERNEL = os.path.join(HERE, "kernel.py")
PYTHON = "/bin/python"


# ---- Notebooks as files ----

class NotebookError(ValueError):
    """A file that is not a notebook this application reads; the message says why, for the user."""


def text_of(value):
    """A source, a stream's text or a text output as one string (a file holds them as lists of lines)."""
    if isinstance(value, list):
        return "".join(v for v in value if isinstance(v, str))
    return value if isinstance(value, str) else ""


def lines_of(text):
    """The other way, as nbformat stores multi-line strings."""
    return text.splitlines(True)


def new_id():
    return os.urandom(4).hex()


def new_cell(kind="code", source="", ids=True):
    cell = {"cell_type": kind, "metadata": {}, "source": lines_of(source)}
    if kind == "code":
        cell.update(execution_count=None, outputs=[])
    if ids:
        cell["id"] = new_id()
    return cell


def new_notebook():
    return {"cells": [new_cell()],
            "metadata": {"kernelspec": {"display_name": "Python 3 (ipykernel)", "language": "python", "name": "python3"},
                         "language_info": {"name": "python"}},
            "nbformat": 4, "nbformat_minor": 5}


def has_ids(nb):
    """Whether this notebook's cells carry ids (nbformat 4.5 on): a cell added to it gets one, or does not."""
    return nb.get("nbformat_minor", 0) >= 5


def load(text):
    """A notebook from a file's text. Raises NotebookError for anything else. An empty file is a new notebook."""
    if not text.strip():
        return new_notebook()
    try:
        nb = json.loads(text)
    except ValueError as e:
        raise NotebookError(f"it is not a notebook (not JSON: {e})") from None
    if not isinstance(nb, dict):
        raise NotebookError("it is not a notebook")
    version = nb.get("nbformat")
    if version != 4:
        if isinstance(version, int) and version < 4:
            raise NotebookError(f"it is in the notebook format {version}, older than this reads: open and save it in Jupyter to convert it")
        raise NotebookError("it is not a notebook of format 4" if version is None else f"it is in a notebook format ({version}) newer than this reads")
    problems = check(nb)
    if problems:
        raise NotebookError("it is not a valid notebook: " + problems[0])
    return nb


def check(nb):
    """What is wrong with a notebook as nbformat 4 has them: a list of sentences, empty for none."""
    wrong = []
    lines = lambda v: isinstance(v, str) or (isinstance(v, list) and all(isinstance(x, str) for x in v))  # noqa: E731
    if not isinstance(nb.get("nbformat_minor"), int) or not isinstance(nb.get("metadata"), dict) or not isinstance(nb.get("cells"), list):
        return ["it lacks nbformat_minor, metadata or cells"]
    seen = set()
    for n, cell in enumerate(nb["cells"]):
        where = f"cell {n + 1}"
        if not isinstance(cell, dict) or cell.get("cell_type") not in ("code", "markdown", "raw"):
            wrong.append(f"{where} is not a code, markdown or raw cell")
            continue
        if not lines(cell.get("source")) or not isinstance(cell.get("metadata"), dict):
            wrong.append(f"{where} lacks its source or metadata")
        if has_ids(nb):
            if not isinstance(cell.get("id"), str) or not re.fullmatch(r"[a-zA-Z0-9\-_]{1,64}", cell["id"]) or cell["id"] in seen:
                wrong.append(f"{where} has no id of its own")
            seen.add(cell.get("id") if isinstance(cell.get("id"), str) else None)
        if cell["cell_type"] != "code":
            if "outputs" in cell or "execution_count" in cell:
                wrong.append(f"{where} is not code but has outputs")
            continue
        if not isinstance(cell.get("outputs"), list) or not ("execution_count" in cell and isinstance(cell["execution_count"], (int, type(None)))):
            wrong.append(f"{where} lacks its outputs or execution count")
            continue
        for out in cell["outputs"]:
            kind = out.get("output_type") if isinstance(out, dict) else None
            ok = (kind == "stream" and out.get("name") in ("stdout", "stderr") and lines(out.get("text"))) \
                or (kind in ("display_data", "execute_result") and isinstance(out.get("data"), dict) and isinstance(out.get("metadata"), dict)
                    and (kind == "display_data" or isinstance(out.get("execution_count"), (int, type(None))))) \
                or (kind == "error" and isinstance(out.get("ename"), str) and isinstance(out.get("evalue"), str) and lines(out.get("traceback")) and not isinstance(out["traceback"], str))
            if not ok:
                wrong.append(f"{where} has an output that is not a stream, a display, a result or an error")
    return wrong


def dump(nb):
    """A notebook as a file's text, as nbformat writes one: keys in order, one space a level, a last newline."""
    return json.dumps(nb, ensure_ascii=False, indent=1, sort_keys=True, separators=(",", ": ")) + "\n"


def write(path, nb):
    """Writes the notebook beside its name, then over it: a failure part way leaves the old file."""
    part = f"{path}.part{os.getpid()}"
    try:
        with open(part, "w", encoding="utf-8", newline="\n") as f:
            f.write(dump(nb))
        os.replace(part, path)
    except OSError:
        try:
            os.unlink(part)
        except OSError:
            pass
        raise


# ---- What a kernel says, as a cell's outputs ----

def bundle(data):
    """A mime bundle as a file holds it, by nbformat's rule: text (text/*, an SVG, JavaScript) as a list of its lines,
    anything else (a picture in base64, JSON) as it is."""
    return {mime: lines_of(value) if isinstance(value, str) and (mime.startswith("text/") or mime in ("image/svg+xml", "application/javascript")) else value
            for mime, value in (data or {}).items()}


def add_output(cell, kind, content, state):
    """Adds what one message of a kernel says to a code cell's outputs. `state` is a dict kept for the
    run (a clear_output waiting for the next output) and for the notebook ("displays": outputs by display id).
    True if the cell's outputs changed."""
    outs = cell["outputs"]
    if kind == "clear_output":
        if content.get("wait"):
            state["clear"] = True
        else:
            outs.clear()
        return not content.get("wait")
    if kind == "update_display_data":
        shown = state.setdefault("displays", {}).get((content.get("transient") or {}).get("display_id"), [])
        for out in shown:
            out["data"], out["metadata"] = bundle(content.get("data")), content.get("metadata") or {}
        return bool(shown)
    if kind not in ("stream", "display_data", "execute_result", "error"):
        return False
    if state.pop("clear", False):
        outs.clear()
    if kind == "stream":
        name = "stderr" if content.get("name") == "stderr" else "stdout"
        if outs and outs[-1].get("output_type") == "stream" and outs[-1].get("name") == name:
            outs[-1]["text"] = lines_of(text_of(outs[-1]["text"]) + text_of(content.get("text")))
        else:
            outs.append({"name": name, "output_type": "stream", "text": lines_of(text_of(content.get("text")))})
    elif kind == "error":
        outs.append({"ename": str(content.get("ename", "")), "evalue": str(content.get("evalue", "")), "output_type": "error",
                     "traceback": [str(line) for line in content.get("traceback") or []]})
    else:
        out = {"data": bundle(content.get("data")), "metadata": content.get("metadata") or {}, "output_type": kind}
        if kind == "execute_result":
            out["execution_count"] = content.get("execution_count")
        outs.append(out)
        display = (content.get("transient") or {}).get("display_id")
        if display:
            state.setdefault("displays", {}).setdefault(display, []).append(out)
    return True


# ---- Escaping: the only ways a notebook's contents reach a page ----

_ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])")
_UNSAFE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")


def plain(text):
    """Text a program printed as it would look once printed: colour codes gone, a line overwritten after a
    carriage return or rubbed out by backspaces as a terminal would leave it, other control characters shown as marks."""
    text = _ANSI.sub("", text).replace("\r\n", "\n")
    if "\r" in text or "\b" in text:
        lines = []
        for line in text.split("\n"):
            line = line.rstrip("\r").rsplit("\r", 1)[-1]
            while "\b" in line:
                line, n = re.subn(r"[^\x08]\x08", "", line, count=1)
                if not n:
                    line = line.replace("\b", "")
            lines.append(line)
        text = "\n".join(lines)
    return _UNSAFE.sub("\ufffd", text)


def esc(text):
    """Text from a notebook as HTML."""
    return html.escape(plain(text), quote=True)


# Elements of an HTML output that are kept (with no attribute but those below); any other is replaced by its contents.
_KEEP = {"table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "p", "div", "span", "br", "hr", "b", "i", "em", "strong", "u", "s",
         "code", "pre", "kbd", "samp", "sub", "sup", "small", "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "img"}
# Elements dropped with everything in them.
_DROP = {"script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "svg", "math", "template", "noscript", "head", "title",
         "form", "textarea", "select", "button", "canvas", "audio", "video", "map", "dialog", "noembed", "noframes", "xmp", "plaintext"}
_VOID = {"br", "hr", "img", "input", "link", "meta", "base", "area", "col", "embed", "source", "track", "wbr", "param"}
_PICTURE = re.compile(r"data:image/(png|jpeg|gif);base64,[A-Za-z0-9+/=]+\Z")
MOST_HTML = 400_000


class _Cleaner(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.open, self.dropped, self.seen = [], [], [], False

    def handle_starttag(self, tag, attrs):
        if self.dropped:
            if tag in _DROP and tag not in _VOID:
                self.dropped.append(tag)
            return
        if tag in _DROP:
            if tag not in _VOID:
                self.dropped.append(tag)
            return
        if tag not in _KEEP or len(self.open) > 100:
            return
        attrs = {name.lower(): value or "" for name, value in attrs}
        if tag == "img":
            src = re.sub(r"\s+", "", attrs.get("src", ""))
            if not _PICTURE.match(src):
                self.out.append(f"<small>[a picture that is not in the notebook itself is not shown{': ' + html.escape(plain(attrs['alt'])) if attrs.get('alt') else ''}]</small>")
                self.seen = True
                return
            size = "".join(f' {name}="{attrs[name]}"' for name in ("width", "height") if re.fullmatch(r"\d{1,5}", attrs.get(name, "")))
            self.out.append(f'<img src="{src}" alt="{html.escape(plain(attrs.get("alt", "")), quote=True)}"{size}>')
            self.seen = True
            return
        kept = ""
        if tag in ("td", "th"):
            kept = "".join(f' {name}="{attrs[name]}"' for name in ("colspan", "rowspan") if re.fullmatch(r"\d{1,4}", attrs.get(name, "")))
        self.out.append(f"<{tag}{kept}>")
        if tag not in _VOID:
            self.open.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in _VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self.dropped:
            if tag == self.dropped[-1]:
                self.dropped.pop()
            return
        if tag in self.open:
            while self.open:
                closing = self.open.pop()
                self.out.append(f"</{closing}>")
                if closing == tag:
                    break

    def handle_data(self, data):
        if not self.dropped:
            self.out.append(html.escape(plain(data), quote=True))
            self.seen = self.seen or bool(data.strip())

    def finish(self):
        self.close()
        while self.open:
            self.out.append(f"</{self.open.pop()}>")
        return "".join(self.out)


def clean_html(text):
    """An output that is HTML (a pandas table) as HTML that is safe to show: built again from an allow-list, element
    by element, with every attribute left behind but a table cell's span and a picture carried in the notebook itself.
    No script, style, frame, form, link or event handler survives, and nothing in it names anywhere to fetch from.
    Returns "" when nothing to see is left (a display that was all script)."""
    cleaner = _Cleaner()
    try:
        cleaner.feed(text[:MOST_HTML])
        made = cleaner.finish()
    except Exception:  # noqa: BLE001 (a parser's failure on hostile text shows nothing)
        return ""
    return made if cleaner.seen else ""


def picture(mime, value, metadata=None):
    """An image output as an <img> whose source is a data: URL made here, or "" if it is not one this shows.
    (An SVG is shown as a picture, where a browser runs no script in it and fetches nothing for it.)"""
    if mime == "image/svg+xml":
        data = base64.b64encode(text_of(value).encode("utf-8")).decode("ascii")
    else:
        data = re.sub(r"\s+", "", text_of(value))
    if mime not in ("image/png", "image/jpeg", "image/gif", "image/svg+xml") or not data or not re.fullmatch(r"[A-Za-z0-9+/=]+", data):
        return ""
    size, about = "", (metadata or {}).get(mime) if isinstance(metadata, dict) else None
    if isinstance(about, dict):
        size = "".join(f' {name}="{about[name]}"' for name in ("width", "height") if isinstance(about.get(name), int) and 0 < about[name] < 100_000)
    return f'<p><img src="data:{mime};base64,{data}" alt="picture"{size}></p>'


class Links:
    """The addresses a text cell links to, by number: a page's link is `u<n>`, and only http and https get one."""

    def __init__(self):
        self.urls = []

    def number(self, url):
        if not re.match(r"https?://[^\s<>\"']+\Z", url, re.I):
            return None
        if url not in self.urls:
            self.urls.append(url)
        return self.urls.index(url)

    def url(self, n):
        return self.urls[n] if 0 <= n < len(self.urls) else None


_INLINE = re.compile(r"(?P<dmath>\$\$(?!\s*\$).+?\$\$)|(?P<math>(?<![\\\w$])\$(?![\s$])[^$]*?(?<![\s\\])\$(?![\w$]))|(`+)(.+?)\3|!\[([^\]]*)\]\(([^)\s]*)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|\*\*(.+?)\*\*|__(.+?)__|\*(?!\s)(.+?)(?<!\s)\*|(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)|<(https?://[^>\s]+)>")


def _inline(text, links, formulas=None):
    out, at = [], 0
    for m in _INLINE.finditer(text):
        out.append(esc(text[at:m.start()]))
        at = m.end()
        if m.group("dmath") or m.group("math"):
            # (Mathematics: a picture where it can be drawn, its source otherwise.)
            out.append((formulas.shown(m.group(0)) if formulas is not None else "") or esc(m.group(0)))
        elif m.group(3):
            out.append(f"<code>{esc(m.group(4).strip())}</code>")
        elif m.group(5) is not None:
            out.append(f"<small>[picture: {esc(m.group(5) or m.group(6))}]</small>")
        elif m.group(7) or m.group(13):
            label, url = (m.group(7), m.group(8)) if m.group(7) else (m.group(13), m.group(13))
            n = links.number(url) if links is not None else None
            out.append(f'<a href="u{n}">{_inline(label, None, formulas)}</a>' if n is not None else _inline(label, None, formulas))
        elif m.group(9) or m.group(10):
            out.append(f"<strong>{_inline(m.group(9) or m.group(10), links, formulas)}</strong>")
        else:
            out.append(f"<em>{_inline(m.group(11) or m.group(12), links, formulas)}</em>")
    out.append(esc(text[at:]))
    return "".join(out)


def markdown(text, links=None, formulas=None):
    """A text cell as HTML: headings, paragraphs, lists, quotations, code, rules, tables, emphasis and links, each
    built here from escaped text. HTML written in the cell is shown as the text it is; mathematics between dollar
    signs is a picture where `formulas` can draw it, and as written otherwise."""
    out, para, lines, i = [], [], plain(text).split("\n"), 0

    def flush():
        if para:
            out.append(f"<p>{_inline(' '.join(para), links, formulas)}</p>")
            para.clear()

    row = lambda line: [c.strip() for c in line.strip().strip("|").split("|")]  # noqa: E731
    while i < len(lines):
        line = lines[i]
        s = line.strip()
        fence = re.match(r"\s*(```+|~~~+)", line)
        if fence:
            flush()
            body = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith(fence.group(1)):
                body.append(lines[i])
                i += 1
            out.append(f"<pre>{html.escape(chr(10).join(body))}</pre>")
        elif not s:
            flush()
        elif m := re.match(r"(#{1,6})\s+(.*?)\s*#*$", s):
            flush()
            out.append(f"<h{len(m.group(1))}>{_inline(m.group(2), links, formulas)}</h{len(m.group(1))}>")
        elif re.fullmatch(r"([-*_])(\s*\1){2,}", s):
            flush()
            out.append("<hr>")
        elif s.startswith(">"):
            flush()
            quote = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote.append(lines[i].strip()[1:].strip())
                i += 1
            out.append(f"<blockquote>{markdown(chr(10).join(quote), links, formulas)}</blockquote>")
            continue
        elif m := re.match(r"\s*([-*+]|\d+[.)])\s+", line):
            flush()
            kind = "ul" if m.group(1) in "-*+" else "ol"
            marker = re.compile(r"\s*(?:[-*+])\s+(.*)" if kind == "ul" else r"\s*\d+[.)]\s+(.*)")
            items = []
            while i < len(lines) and lines[i].strip():
                item = marker.match(lines[i])
                if item:
                    items.append(item.group(1))
                elif items and lines[i].startswith(" "):
                    items[-1] += " " + lines[i].strip()
                else:
                    break
                i += 1
            out.append(f"<{kind}>{''.join(f'<li>{_inline(item, links, formulas)}</li>' for item in items)}</{kind}>")
            continue
        elif "|" in s and i + 1 < len(lines) and re.fullmatch(r"\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?", lines[i + 1].strip()):
            flush()
            head = row(line)
            i += 2
            body = []
            while i < len(lines) and "|" in lines[i]:
                body.append(row(lines[i]))
                i += 1
            cells = lambda tag, cols: "".join(f"<{tag}>{_inline(c, links, formulas)}</{tag}>" for c in cols)  # noqa: E731
            out.append(f"<table><thead><tr>{cells('th', head)}</tr></thead><tbody>{''.join(f'<tr>{cells("td", r)}</tr>' for r in body)}</tbody></table>")
            continue
        else:
            para.append(s)
        i += 1
    flush()
    return "".join(out)


# ---- Mathematics ----

MOST_FORMULA = 2000


def draw_formula(latex, size=14, density=1.0, colour="#111111"):
    """LaTeX mathematics (between dollar signs) as a PNG with no background, drawn by matplotlib's mathtext at `size`
    pixels to the em and `density` of the screen's pixels to each of the desktop's: (PNG, width, height) with the
    size in the desktop's pixels, or None for what mathtext does not read (an environment, a macro it has not) or
    where there is no matplotlib. mathtext is a parser of its own: no TeX runs, and nothing the text names is read."""
    text = latex.strip()
    if text.startswith("$$") and text.endswith("$$") and len(text) > 4:
        text = text[1:-1]
    if not (text.startswith("$") and text.endswith("$") and len(text) > 2):
        text = f"${text}$"
    text = " ".join(text.replace("\\displaystyle", " ").split())
    if len(text) > MOST_FORMULA or "$" in text[1:-1].replace("\\$", ""):
        return None
    try:
        import io
        import struct
        from matplotlib import figure, font_manager, mathtext
        prop = font_manager.FontProperties(size=size)
        width, height, depth, _, _ = mathtext.MathTextParser("path").parse(text, dpi=72, prop=prop)
        if not (0 < width < 4000 and 0 < height < 2000):
            return None
        fig = figure.Figure(figsize=(width / 72, height / 72))
        fig.text(0, depth / height, text, fontproperties=prop, color=colour)
        made = io.BytesIO()
        fig.savefig(made, dpi=72 * density, format="png", transparent=True)
        png = made.getvalue()
        across, down = struct.unpack(">II", png[16:24])
        return png, max(1, round(across / density)), max(1, round(down / density))
    except Exception:  # noqa: BLE001 (it is shown as its source instead)
        return None


class Formulas:
    """Formulas as pictures, each drawn once: kept by what it says (with the size and density it was drawn at) here
    and, as PNG files, in `cache` (a directory, made when first written to; None for no files). With `wait` False a
    formula not yet drawn is drawn by a thread of this object's, and `shown` gives "" for it until it is: `fresh`
    turns true when one has come, for whoever shows the page to show it again. matplotlib is imported at the first
    formula drawn, never before."""

    def __init__(self, size=14, density=1.0, cache=None, wait=True):
        self.size, self.density, self.cache, self.wait = size, density, cache, wait
        self.made, self.asked = {}, []
        self.lock = threading.Lock()
        self.thread, self.fresh = None, False
        self.left = [1 << 20]       # what a page may still spend on formulas' pictures: render sets it for each page

    def _key(self, latex):
        return hashlib.sha256(f"1 {self.size} {self.density} {latex}".encode("utf-8")).hexdigest()

    def _draw(self, key, latex):
        made = draw_formula(latex, self.size, self.density)
        if made and self.cache:
            try:
                os.makedirs(self.cache, exist_ok=True)
                with open(os.path.join(self.cache, f"{key}.png.new"), "wb") as f:
                    f.write(made[0])
                os.replace(os.path.join(self.cache, f"{key}.png.new"), os.path.join(self.cache, f"{key}.png"))
            except OSError:
                pass
        with self.lock:
            self.made[key] = made
            self.fresh = True

    def _work(self):
        while True:
            with self.lock:
                if not self.asked:
                    self.thread = None
                    return
                key, latex = self.asked.pop(0)
            self._draw(key, latex)

    def get(self, latex):
        """(PNG, width, height) for a formula; None where it cannot be drawn, or is not drawn yet."""
        key = self._key(latex)
        with self.lock:
            if key in self.made:
                return self.made[key]
        if self.cache:
            try:
                with open(os.path.join(self.cache, f"{key}.png"), "rb") as f:
                    png = f.read(1 << 20)
                import struct
                across, down = struct.unpack(">II", png[16:24])
                if png[:8] == b"\x89PNG\r\n\x1a\n" and 0 < across < 40_000 and 0 < down < 40_000:
                    with self.lock:
                        self.made[key] = (png, max(1, round(across / self.density)), max(1, round(down / self.density)))
                    return self.made[key]
            except (OSError, ValueError):
                pass
        if self.wait:
            self._draw(key, latex)
            return self.made[key]
        with self.lock:
            if all(k != key for k, _ in self.asked):
                self.asked.append((key, latex))
            if self.thread is None:
                self.thread = threading.Thread(target=self._work, daemon=True)
                self.thread.start()
        return None

    def pending(self):
        with self.lock:
            return self.thread is not None

    def shown(self, latex):
        """A formula as an <img> (its source as the picture's description), or "" where it is to be shown as text."""
        made = self.get(latex)
        if not made:
            return ""
        tag = f'<img src="data:image/png;base64,{base64.b64encode(made[0]).decode("ascii")}" alt="{esc(latex)}" width="{made[1]}" height="{made[2]}">'
        if len(tag) > self.left[0]:
            return ""
        self.left[0] -= len(tag)
        return tag


# ---- The page ----

BASE = "/nbapp/"
# What a link of the page asks for: the page's `href` is a cell's key times 16 plus one of these.
ACTIONS = ("run", "edit", "add-code", "add-text")
LIMIT = 880 * 1024       # the page fits one call to the desktop, a mebibyte with its header
MOST_LINES, MOST_TEXT = 400, 40_000


def editor_id(key):
    """The id of the element that holds a cell's source while the cell is the one edited: where the window's editor stands."""
    return f"e{key}"


def href(action, key=0):
    return f'href="{key * 16 + ACTIONS.index(action)}"'


def link_of(text):
    """What a followed link asks for: ("run", key), ..., ("url", n), or None for anything the page did not make."""
    m = re.fullmatch(re.escape(BASE) + r"(u?)(\d{1,12})", text)
    if not m:
        return None
    n = int(m.group(2))
    if m.group(1):
        return ("url", n)
    return (ACTIONS[n % 16], n // 16) if n % 16 < len(ACTIONS) else None


def _pre(text, tag="", most=(MOST_LINES, MOST_TEXT), ident=""):
    """Printed text as a <pre> (with the id `ident`, the application's own, if one is given); with `tag` ("del" for
    errors) each line is one."""
    lines = plain(text).split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    kept, size = [], 0
    for line in lines[:most[0]]:
        if size + len(line) + 1 > most[1]:
            break
        kept.append(line)
        size += len(line) + 1
    note = ""
    if len(kept) < len(lines):
        if not kept:
            kept = [lines[0][:most[1]]]
        note = f"<p><small>[{len(lines) - len(kept):,} more lines are in the notebook and not shown]</small></p>" if len(lines) > 1 else "<p><small>[the rest of the line is not shown]</small></p>"
    lines = kept
    if tag:
        body = "".join(f"<{tag}>{html.escape(line) or ' '}</{tag}>" for line in lines)
    else:
        body = html.escape("\n".join(lines))
    return f"<pre{f' id={chr(34)}{ident}{chr(34)}' if ident else ''}>{body or ' '}</pre>{note}"


def _output(out, links, pictures, most, formulas=None):
    """One output of a cell as HTML. A picture is put in only while `pictures` (a budget of bytes, a list of one) lasts."""
    kind = out.get("output_type")
    if kind == "stream":
        return _pre(text_of(out.get("text")), "del" if out.get("name") == "stderr" else "", most)
    if kind == "error":
        trace = "\n".join(str(line) for line in out.get("traceback") or []) or f"{out.get('ename', '')}: {out.get('evalue', '')}"
        return _pre(trace, "del", most)
    if kind not in ("display_data", "execute_result"):
        return ""
    data = out.get("data") if isinstance(out.get("data"), dict) else {}
    label = f"<p><small>Out [{out['execution_count']}]:</small></p>" if kind == "execute_result" and isinstance(out.get("execution_count"), int) else ""
    for mime in ("image/png", "image/jpeg", "image/gif", "image/svg+xml"):
        if mime in data:
            made = picture(mime, data[mime], out.get("metadata"))
            if made and len(made) <= pictures[0]:
                pictures[0] -= len(made)
                return label + made
            if made:
                return f"{label}<p><small>[a picture of {len(made) * 3 // 4 // 1024:,} KB is in the notebook and not shown: the window shows about {LIMIT * 9 // 16 // 1024} KB of pictures at once, those of the cells run last first]</small></p>"
    if "text/html" in data:
        made = clean_html(text_of(data["text/html"]))
        if made and len(made) <= most[1] * 4:
            return f"{label}<div>{made}</div>"
    if "text/markdown" in data:
        return f"{label}<div>{markdown(text_of(data['text/markdown']), links, formulas)}</div>"
    if "text/latex" in data and formulas is not None:
        made = formulas.shown(text_of(data["text/latex"]))
        if made:
            return f"{label}<p>{made}</p>"
    if "text/plain" in data:
        return label + _pre(text_of(data["text/plain"]), "", most)
    if "text/latex" in data:
        return label + _pre(text_of(data["text/latex"]), "", most)
    if "application/json" in data:
        return label + _pre(json.dumps(data["application/json"], indent=1, ensure_ascii=False, default=str), "", most)
    return f"{label}<p><small>[an output of the kind {esc(', '.join(sorted(str(k) for k in data)) or 'nothing')} is not shown here]</small></p>"


def render(nb, keys, links=None, selected=None, running=None, queued=(), recent=(), formulas=None):
    """The page for a notebook. `keys` are the application's own numbers for the cells, in order (a link names a cell
    by its key); `selected` the key of the cell being edited, `running` of the one a kernel is running, `queued` those
    waiting; `recent` keys of cells in the order their pictures should be kept when not all fit (the last run first);
    `formulas` (a Formulas) draws mathematics, which is shown as its source without one."""
    links = links if links is not None else Links()
    most = (MOST_LINES, MOST_TEXT)
    while True:
        # (Pictures are shared out first: to the cells run last, then down the notebook.)
        left = [LIMIT * 3 // 4]
        if formulas is not None:
            formulas.left = [LIMIT // 8]
        made = {}
        order = [k for k in recent if k in keys] + [k for k in keys if k not in recent]
        for key in order:
            cell = nb["cells"][keys.index(key)]
            if cell.get("cell_type") == "code":
                made[key] = "".join(_output(out, links, left, most, formulas) for out in cell.get("outputs") or [] if isinstance(out, dict))
        parts = []
        for key, cell in zip(keys, nb["cells"]):
            kind, source = cell.get("cell_type"), text_of(cell.get("source"))
            # (The cell being edited: the window's editor stands in place of its source.)
            ident = editor_id(key) if key == selected else ""
            if kind == "code":
                count = "*" if key == running else "…" if key in queued else cell.get("execution_count") if isinstance(cell.get("execution_count"), int) else " "
                parts.append(f'<p id="c{key}"><b>In [{count}]:</b> <small><a {href("run", key)}>Run</a> · <a {href("edit", key)}>Edit</a></small></p>'
                             f'{_pre(source, "", (2000, 200_000), ident)}{made.get(key, "")}')
            else:
                name = "Text" if kind == "markdown" else "Raw"
                body = (markdown(source, links, formulas) or "<p><small>(an empty text cell)</small></p>") if kind == "markdown" and key != selected else _pre(source, "", (2000, 200_000), ident)
                parts.append(f'<div id="c{key}">{body}</div><p><small>{name}: <a {href("edit", key)}>Edit</a></small></p>')
        parts.append(f'<hr><p><small><a {href("add-code")}>Add a code cell</a> · <a {href("add-text")}>Add a text cell</a></small></p>')
        page = "".join(parts)
        if len(page.encode("utf-8")) <= LIMIT or most[0] <= 5:
            return page
        most = (most[0] // 4, most[1] // 4)


# ---- The kernel ----

class Kernel:
    """A kernel process (kernel.py) and its messages. What it says is put on `messages` by two threads: its
    messages as dicts ({"msg_type", "parent", "content"}), what its programs print on its own standard
    output as stream messages with no parent, and {"msg_type": "dead", "content": {"code": n}} when it has gone."""

    def __init__(self, cwd, python=PYTHON, kernel=KERNEL):
        self.messages = queue.Queue()
        self.sent = 0
        to_kernel, ours = os.pipe()
        theirs, from_kernel = os.pipe()
        os.set_inheritable(to_kernel, True)
        os.set_inheritable(from_kernel, True)
        try:
            self.process = subprocess.Popen([python, kernel, str(to_kernel), str(from_kernel)], cwd=cwd, pass_fds=(to_kernel, from_kernel),
                                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        finally:
            os.close(to_kernel)
            os.close(from_kernel)
        self.writer = os.fdopen(ours, "w", encoding="utf-8", newline="\n")
        self.reader = os.fdopen(theirs, "r", encoding="utf-8", newline="\n")
        self.lock = threading.Lock()
        self.threads = [threading.Thread(target=self._messages, daemon=True), threading.Thread(target=self._printed, daemon=True)]
        for thread in self.threads:
            thread.start()

    def _messages(self):
        try:
            for line in self.reader:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if isinstance(message, dict) and isinstance(message.get("content"), dict):
                    self.messages.put(message)
        except (OSError, ValueError):
            pass
        code = self.process.wait()
        self.threads[1].join(2)
        self.messages.put({"msg_type": "dead", "parent": None, "content": {"code": code}})

    def _printed(self):
        try:
            while piece := self.process.stdout.read1(65536):
                self.messages.put({"msg_type": "stream", "parent": None, "content": {"name": "stdout", "text": piece.decode("utf-8", "replace")}})
        except (OSError, ValueError):
            pass

    def send(self, kind, content):
        """Sends a request; returns its id, which the answers carry as their parent."""
        with self.lock:
            self.sent += 1
            name = f"a{self.sent}"
            try:
                self.writer.write(json.dumps({"msg_type": kind, "id": name, "content": content}, ensure_ascii=False) + "\n")
                self.writer.flush()
            except (OSError, ValueError):
                pass        # (it has gone: "dead" says so)
            return name

    def execute(self, code):
        return self.send("execute_request", {"code": code, "silent": False, "store_history": True, "allow_stdin": True, "stop_on_error": True})

    def get(self, timeout=None):
        """The next message, or None if none comes in `timeout` seconds (0: none waiting)."""
        try:
            return self.messages.get(timeout=timeout) if timeout else self.messages.get_nowait()
        except queue.Empty:
            return None

    def alive(self):
        return self.process.poll() is None

    def _signal(self, number):
        try:
            os.killpg(self.process.pid, number)
        except OSError:
            try:
                self.process.send_signal(number)
            except OSError:
                pass

    def interrupt(self):
        """Interrupts the cell that is running, as Ctrl-C would in a terminal (and whatever programs it started)."""
        self._signal(signal.SIGINT)

    def stop(self):
        """Ends the kernel and what it started, at once."""
        if self.alive():
            self._signal(signal.SIGKILL)
        try:
            self.process.wait(5)
        except subprocess.TimeoutExpired:
            pass
        for f in (self.writer, self.process.stdout):
            try:
                f.close()
            except (OSError, ValueError):
                pass


def run_all(nb, cwd, python=PYTHON, say=None):
    """Runs every code cell of a notebook in a new kernel, in order, stopping at an error. Returns the kernel's banner."""
    kernel, state, banner = Kernel(cwd, python), {}, ""
    try:
        for cell in nb["cells"]:
            if cell.get("cell_type") != "code" or not text_of(cell["source"]).strip():
                continue
            cell["outputs"], cell["execution_count"] = [], None
            request = kernel.execute(text_of(cell["source"]))
            while True:
                m = kernel.get(600)
                if m is None or m["msg_type"] == "dead":
                    raise RuntimeError("the kernel stopped")
                kind, content = m["msg_type"], m["content"]
                if kind == "kernel_info_reply":
                    banner = content.get("banner", "")
                    nb["metadata"]["language_info"] = content.get("language_info", {})
                elif kind == "execute_reply" and m.get("parent") == request:
                    cell["execution_count"] = content.get("execution_count")
                    if say:
                        say(cell, content)
                    if content.get("status") != "ok":
                        return banner
                    break
                elif m.get("parent") in (request, None):
                    add_output(cell, kind, content, state)
        return banner
    finally:
        kernel.stop()


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a != "--run"]
    with open(args[0], encoding="utf-8") as f:
        book = load(f.read())
    if "--run" in sys.argv[1:]:
        print(run_all(book, os.path.dirname(os.path.abspath(args[0]))))
        write(args[0], book)
    else:
        print(render(book, list(range(1, len(book["cells"]) + 1))))
