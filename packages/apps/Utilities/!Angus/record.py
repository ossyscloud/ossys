"""The record of what Angus did (ADR 0175): a line for each action, done or refused, and for each file shown.

It is the Net module's, beside the key and the user's choices, where no program can change it: Angus adds a line before each
thing it does, and a line once there is never altered. The user reads it here, in Angus and in Configure, and can clear it, which the
page itself asks about. It holds names and sizes, and no file's contents nor any window's title.

  Record   what the actions write their lines by
  View     its window, the same in both programs
"""

import threading
import time

import anguslib as a

GIVEN = 200         # lines shown at first, and more at each "Older"
# How it was allowed, or what became of it, in words.
ANSWERS = {"free": "not asked", "allowed": "folder allowed", "session": "by your earlier yes", "taken": "taken back by you", "yes": "you said yes", "no": "you said no", "refused": "refused", "failed": "failed",
           "ran": "ended", "read": "read", "back": "put back by you", "shown": "shown by you", "cleared": ""}


class Record:
    """`write` adds a line. Raises OSError if it is not there: then nothing is to be done."""

    def __init__(self, asker):
        self.asker = asker

    def write(self, answer, what, sent=""):
        """`answer`: one of ANSWERS."""
        import ossys
        try:
            self.asker.note(answer, what, sent)
        except ossys.Error as e:
            raise OSError(5, str(e.code)) from None
        except ossys.CallError as e:
            raise OSError(5, type(e).__name__) from None


def table(lines):
    """The record's lines (ossys:model's `entry`, the newest first) as HTML; where some are gone, that is said."""
    out, above = [], None
    gone = lambda n: f"<tr><td colspan=\"3\"><small><i>{n:,} older line{'' if n == 1 else 's'} no longer kept</i></small></td></tr>"  # noqa: E731
    for e in lines:
        if above is not None and above - e["number"] > 1:
            out.append(gone(above - e["number"] - 1))
        above = e["number"]
        when = time.strftime("%d %b %Y, %H:%M:%S", time.localtime(e["at"]))
        out.append(f"<tr><td><small>{a.esc(when)}</small></td><td><small>{a.esc(ANSWERS.get(e['answer'], e['answer']))}</small></td>"
                   f"<td>{a.esc(e['what'].replace(chr(92) + chr(34), chr(34)))}{f' <small>({a.esc(e["sent"])})</small>' if e['sent'] else ''}</td></tr>")
    return f"<table>{''.join(out)}</table>", (above or 1) - 1


class View:
    """The window. `service`: the interface that has the record; `wake`: called by a thread of its own once the user has answered whether it
    is to be cleared, for the program to call `render`."""

    def __init__(self, service, wake):
        from ossys import wimp
        self.service, self.wake, self.most, self.said, self.asking = service, wake, GIVEN, "", False
        self.window = wimp.create_document("Record of actions - Angus")
        self.id = self.window.id()
        self.window.set_style("sans-serif", 14, False)

    def lines(self):
        """As many of them as are to be shown, the newest first, and whether there may be older ones."""
        found = []
        while len(found) < self.most:
            some = self.service.recorded(found[-1]["number"] if found else 0, min(GIVEN, self.most - len(found)))
            found += some
            if len(some) < GIVEN:
                return found, False
        return found, True

    def render(self):
        import ossys
        try:
            found, more = self.lines()
        except (ossys.Error, ossys.CallError) as e:
            found, more, self.said = [], False, str(getattr(e, "code", "The record could not be read."))
        shown, before = table(found)
        do = ' &nbsp; '.join([*(['<a href="1">Older</a>'] if more else []), *(['<a href="2">Clear the record...</a>'] if found else [])])
        self.window.set_document("<p>Each thing Angus did, was refused or was shown, the newest first: names and sizes, no contents. No program can change it.</p>"
                                 + (f"<p><b>{a.esc(self.said)}</b></p>" if self.said else "") + (f"<p>{do}</p>{shown}" if found else "" if self.said else "<p>There is nothing in it.</p>")
                                 + (f"<p><small><i>{before:,} older line{'' if before == 1 else 's'} no longer kept.</i></small></p>" if found and not more and before else ""), "/record/doc", "")
        self.window.set_status("Kept in this browser, the newest 4,000 lines. Log out forgets it.")

    def link(self, text):
        if text == "/record/1":
            self.most += GIVEN
            self.render()
        elif text == "/record/2" and not self.asking:
            self.asking = True
            threading.Thread(target=self.clear, daemon=True).start()

    def clear(self):
        """(The page asks, for the Net module: nothing here can clear it without the user's own yes.)"""
        import ossys
        try:
            self.said = "" if self.service.clear_record() else self.said
        except (ossys.Error, ossys.CallError) as e:
            self.said = f"It was not cleared. {getattr(e, 'code', '')}"
        self.asking = False
        self.wake()

    def front(self):
        import ossys
        try:
            getattr(self.window, "raise")()
        except (AttributeError, ossys.Error, ossys.CallError):
            pass

    def close(self):
        import ossys
        try:
            self.window.close()
        except (ossys.Error, ossys.CallError):
            pass
