"""The Ask bar (ADR 0187): a small window that a key opens over what the user is doing (Ctrl-Shift-Space; Configure, Windows). As they type it lists what OSSys can
do itself (quick.py), and below that to ask Angus. Return does the row that is marked, the arrows mark another, a click does one; Escape closes it, and
the keyboard is back where it was. Nothing is sent, and no model looked for, unless the row that asks is chosen.

It also opens with what another program gave, by its own "Ask Angus about this" (ADR 0188): that is shown first, with who gave it, and goes only with the
question the user then sends from here; Escape, and it is gone."""

import threading
import time

import actions
import anguslib as a
import quick
from ossys import wimp

WIDE, HIGH = 600, 300
SETTLE = 0.5        # seconds that what was given has been in sight before a Return can send it


class Asking:
    """The bar's own state, apart from its window: what is typed, the rows for it, and which is marked."""

    def __init__(self, known, app, last):
        """`last(text)`: the row that asks the model."""
        self.known, self.app, self.last = known, app, last
        self.text, self.rows, self.at, self.given, self.since = "", [], 0, [], 0

    def typed(self, text):
        if text != self.text:
            self.text = text
            self.list()

    def list(self):
        """With something given, there is only to ask about it: in the user's words, or in these."""
        self.at = 0
        if self.given:
            words = self.text if self.text.strip() else "What went wrong here, and what can I do about it?" if self.given[-1].get("handed") == "output" else "Explain this."
            self.rows = [self.last(words)]
        else:
            self.rows = [*quick.rows(self.text, self.known, self.app), self.last(self.text)] if self.text.strip() else []

    def give(self, files):
        """What programs gave, now."""
        if len(files) > len(self.given):
            self.since = time.monotonic()
        self.given = files
        self.list()

    def settled(self):
        """Whether the user can have seen what a Return would send: one that was on its way to another window is not meant for it."""
        return not self.given or time.monotonic() - self.since >= SETTLE

    def later(self):
        """The files' names have come. What is there stays where it is, and what is marked: Return does what the user has seen. What is new goes below."""
        if self.text.strip() and not self.given:
            have = {(r.does, r.more) for r in self.rows}
            self.rows += [r for r in quick.rows(self.text, self.known, self.app) if r.kind == "file" and (r.does, r.more) not in have]

    def move(self, by):
        if self.rows:
            self.at = (self.at + by) % len(self.rows)

    def marked(self):
        return self.rows[self.at] if self.rows else None


def window(Window):
    """The bar's window, a kind of `Window` (the program's own: a document with links that are numbers)."""

    class Bar(Window):
        def __init__(self, app):
            super().__init__(app, "Ask")
            self.gone, self.came = threading.Event(), False
            self.known = quick.Known(app.desk, lambda: actions.applications())
            self.asking = Asking(self.known, app.doer, app.asks)
            self.place()
            self.field()
            self.window.set_help("The Ask bar: type a name, a setting, a sum or a question, and press Return. Escape closes it.")
            self.render()
            threading.Thread(target=self.look, daemon=True).start()

        def field(self, value=""):
            """The field made anew, by which the page gives it the keyboard and what was typed since the key was pressed."""
            # (By its Cancel the page knows a window to give the keyboard back from, as the file chooser is.)
            wimp.set_toolbar(self.window, [{"kind": "field", "name": "ask", "label": "Ask", "value": value, "options": ["focus", "arrows"]},
                                           {"kind": "button", "name": "cancel", "label": "Cancel"}])

        def place(self):
            try:
                room = self.app.desk.room()
                if not room["phone"]:
                    wide, high = min(WIDE, room["width"] - 20), min(HIGH, room["height"] - 20)
                    self.app.desk.place(self.id, (room["width"] - wide) // 2, room["height"] // 8, wide, high)
            except Exception:  # (where the desktop puts it, then)
                pass

        def look(self):
            self.known.files = self.known.look(self.gone.is_set)
            if not self.gone.is_set():
                self.came = True
                self.app.wake()

        def later(self):
            """(The thread that looked for files has ended.)"""
            if self.came:
                self.came = False
                self.asking.later()
                self.render()

        def giving(self):
            """What was given has changed."""
            self.asking.typed(self.value())
            self.asking.give(list(self.app.given))
            self.render()

        def again(self):
            """The key was pressed with the bar there: what is in it is kept, and marked, so that typing replaces it."""
            self.front()
            self.field(self.value())

        def value(self):
            return dict(self.window.get_values()).get("ask", "")

        def changed(self):
            self.asking.typed(self.value())
            self.render()

        def key(self, name):
            if name == "Escape":
                return self.app.close_ask()
            self.asking.typed(self.value())
            self.asking.move({"ArrowUp": -1, "ArrowDown": 1}.get(name, 0))
            self.render()

        def chosen(self):
            """Return: the row that is marked. (A click does the row it was on, whatever has been typed since.)"""
            self.asking.typed(self.value())
            if (row := self.asking.marked()) and self.asking.settled():
                self.app.do_row(row)

        def render(self):
            self.links, parts, app = {}, [], self.app
            given = "".join(f"<p><small>Goes with your question{a.esc(app.to_whom())}: <b>{a.esc(actions.file_words(f))}</b>{a.esc(', from ' + f['by'] if f.get('by') else '')} &nbsp; {self.href('See it', lambda f=f: app.see_shown(f))} &nbsp; "
                            f"{self.href('Take it out', lambda f=f: app.take_out_given(f))}</small></p>" for f in [*app.showing, *app.given])
            for n, r in enumerate(self.asking.rows):
                words = self.href(a.esc(r.does), lambda r=r: self.app.do_row(r))
                parts.append(f"<tr><td>{'►' if n == self.asking.at else ''}</td><td{' id=\"at\"' if n == self.asking.at else ''}>{f'<b>{words}</b>' if n == self.asking.at else words}</td><td><small>{a.esc(r.more)}</small></td></tr>")
            self.window.set_document(f"{given}<table>{''.join(parts)}</table>" if parts else given + "<p><small>An application, a file, a setting (zoom 125), a sum (12*1.2), <i>find</i> or <i>help</i> and a word, or a question for Angus.</small></p>",
                                     "/angus/doc", "")

        def close(self):
            self.gone.set()
            super().close()
    return Bar
