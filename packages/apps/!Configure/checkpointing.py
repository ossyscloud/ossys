"""The Checkpointing section's pane: the suspended sessions kept, deleted here.

Suspend... on the OSSys menu keeps a session in /home/!Boot/snapshots/<name> (session.json, the memory volumes' files,
and the programs frozen exactly, sealed), wherever /home is kept; the next start offers them on the page's card before
the desktop is shown, where they are resumed (the Filer's, !Filer/session.c). This pane lists them, what each was
running and whether a resume of it has begun somewhere (the marker "taken"), deletes one, asking first on the pane
itself, and renames one (Rename left the start's card for here). It resumes nothing.
While it is open it watches system.home, so it shows the sessions once /home is connected.

A rename is the Filer's (`filer session rename <old> <new>`, asked over its socket as the rest of Configure asks it,
!Filer/session.c): it takes a name as Suspend does, refuses one already kept and a session being resumed (it has the
marker "taken"), has the programs that carry on exactly sealed again for the new name by the Wimp (session.reseal,
which only the Filer is granted: the account's key reaches no program), then renames the directory.

Its one option, sessions.keep (stored as Configure's other choices are), keeps a session after it is resumed, to be
resumed again; off, a resumed session is deleted ten seconds after it is up, as before.
"""

import json
import os
import re
import time

from ossys import wimp

import filer

HOME_OPTION = "system.home"
SNAPSHOTS = "/home/!Boot/snapshots"
KEEP_OPTION = "sessions.keep"
# Minutes between checkpoints made while the session runs ("": none); the task manager makes them.
EVERY_OPTION = "sessions.checkpoint"
EVERY = [("Never", ""), ("1 minute", "1"), ("2 minutes", "2"), ("5 minutes", "5"), ("10 minutes", "10")]
# A session's name, as Suspend takes it (SESSION_NAME in packages/modules/src/wimp.ts), and at most 100 bytes.
NAME = re.compile(r"[^/.\x00-\x1f][^/\x00-\x1f]{0,99}")


def home_kept():
    """Whether /home is the user's storage, connected (only then are sessions kept)."""
    provider, _, rest = wimp.get_option(HOME_OPTION).partition(" ")
    return provider not in ("", "memory") and rest.startswith("online")


def size_text(n):
    return f"{n / 1048576:.1f} MB" if n >= 10 << 20 else f"{max(1, round(n / 1024))} KB"


def sessions():
    """Each session kept, newest first: a dict of its name, when, size, what it was running and whether it is taken."""
    out = []
    try:
        names = os.listdir(SNAPSHOTS)
    except OSError:
        return []
    for name in names:
        if name.startswith("."):
            continue
        where = os.path.join(SNAPSHOTS, name)
        try:
            with open(os.path.join(where, "session.json"), encoding="utf-8") as f:
                kept = json.load(f)
            size = sum(os.path.getsize(os.path.join(where, n)) for n in os.listdir(where))
            made = int(kept.get("time", 0))
            tasks = [str(t) for t in kept.get("tasks", []) if isinstance(t, str)]
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        out.append({"name": name, "time": made, "when": time.strftime("%a %d %b %H:%M", time.localtime(made / 1000)) if made else "at a time not known",
                    "size": size_text(size), "tasks": tasks, "taken": os.path.exists(os.path.join(where, "taken")),
                    "exact": os.path.exists(os.path.join(where, "processes"))})
    return sorted(out, key=lambda s: s["time"], reverse=True)


def delete(name):
    """Deletes a session's directory, whatever it holds (the files in it, then it)."""
    where = os.path.join(SNAPSHOTS, name)
    for top, dirs, files in os.walk(where, topdown=False):
        for n in files:
            os.unlink(os.path.join(top, n))
        for n in dirs:
            os.rmdir(os.path.join(top, n))
    os.rmdir(where)


def rename(old, new):
    """Renames a session (the Filer does it, its frozen programs sealed again for the new name): None, or why not."""
    new = new.strip()
    if not NAME.fullmatch(new) or len(new.encode()) > 100:
        return "a session's name has no '/', does not start with '.', and is at most 100 bytes"
    if new == old:
        return None
    try:
        filer.ask("session", "rename", old, new)
    except OSError as e:
        return str(e) or "the Filer did not answer"
    return None


class Form:
    """The pane: `controls()`, `attach(pane)`, `handle(event)` (True if it took it), `refresh()`, `close()`."""

    def __init__(self):
        self.pane = None
        self.selected = None
        self.asking = None        # the session whose deletion is being asked about
        self.said = ""            # why the last deletion failed
        self.kept = []
        self.watch = wimp.watch_options([HOME_OPTION])

    def made(self):
        out = [
            {"kind": "heading", "label": "Suspended sessions"},
            {"kind": "label", "label": "Suspend... on the OSSys menu keeps the session (the files in memory, the windows, and the programs that can be frozen) "
             "in /home/!Boot/snapshots, wherever /home is kept. The next start offers each, before the desktop is shown."},
            {"kind": "tick", "name": "keep", "label": "Keep a session after it is resumed (else resuming one uses it up)",
             "value": "on" if wimp.get_option(KEEP_OPTION) == "on" else "off"},
            {"kind": "choice", "name": "every", "label": "Checkpoint every",
             "value": dict((v, k) for k, v in EVERY).get(wimp.get_option(EVERY_OPTION), "Never"), "options": [k for k, _ in EVERY]},
            {"kind": "label", "label": "A checkpoint keeps the session as 'Automatic' while it carries on, so that a tab closed or lost can be resumed. "
             "One is made only if you have done something since the last, the time counted from when the last finished."},
        ]
        if not home_kept():
            self.kept = []
            out.append({"kind": "label", "label": "/home is in memory now (or not connected): sessions are kept only in your storage (the Storage section)."})
            return out
        self.kept = sessions()
        if not self.kept:
            out.append({"kind": "label", "label": "None kept."})
            return out
        for s in self.kept:
            taken = " A resume of it has begun elsewhere (or did not finish)." if s["taken"] else ""
            running = ("Running: " + ", ".join(s["tasks"]) + ".") if s["tasks"] else "Nothing to start again."
            exact = " Its programs carry on exactly." if s["exact"] else ""
            out.append({"kind": "label", "label": f"{s['name']}: suspended {s['when']}, {s['size']}. {running}{taken}{exact}"})
        names = [s["name"] for s in self.kept]
        if self.selected not in names:
            self.selected = names[0]
        out.append({"kind": "choice", "name": "session", "label": "Session", "value": self.selected, "options": names})
        if self.said:
            out.append({"kind": "label", "label": self.said})
        if self.asking in names:
            out += [{"kind": "label", "label": f"Delete the session '{self.asking}'? Its files, and the programs kept with it, are deleted: it cannot be resumed afterwards."},
                    {"kind": "button", "name": "cancel-delete", "label": "Cancel"},
                    {"kind": "button", "name": "confirm-delete", "label": "Delete it"}]
        else:
            self.asking = None
            out += [{"kind": "field", "name": "new-name", "label": "New name", "value": ""},
                    {"kind": "button", "name": "delete", "label": "Delete"},
                    {"kind": "button", "name": "rename", "label": "Rename"}]
        return out

    def controls(self):
        return self.made()

    def attach(self, pane):
        self.pane = pane

    def refresh(self):
        if self.pane is not None:
            wimp.set_controls(self.pane, self.made())

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        if kind == "option-changed" and event["text"] == HOME_OPTION:
            self.refresh()
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-changed" and event["text"] == "keep":
            wimp.set_option(KEEP_OPTION, dict(self.pane.get_values()).get("keep", "off"))
            return True
        if kind == "form-changed" and event["text"] == "every":
            wimp.set_option(EVERY_OPTION, dict(EVERY).get(dict(self.pane.get_values()).get("every", "Never"), ""))
            return True
        if kind == "form-changed" and event["text"] == "session":
            self.selected = dict(self.pane.get_values()).get("session", self.selected)
            self.asking = None
            self.refresh()
            return True
        if kind == "form-button":
            what = event["text"]
            self.selected = dict(self.pane.get_values()).get("session", self.selected)
            self.said = ""
            if what == "delete":
                self.asking = self.selected
            elif what == "rename" and self.selected in [s["name"] for s in sessions()]:
                new = dict(self.pane.get_values()).get("new-name", "")
                try:
                    why = rename(self.selected, new)
                except OSError as e:
                    why = e.strerror
                if why:
                    self.said = f"The session '{self.selected}' was not renamed: {why}."
                else:
                    self.selected = new.strip()
                self.asking = None
            elif what == "confirm-delete" and self.asking in [s["name"] for s in sessions()]:
                try:
                    delete(self.asking)
                except OSError as e:
                    self.said = f"The session '{self.asking}' could not be deleted: {e.strerror}."
                self.asking = None
            else:
                self.asking = None
            self.refresh()
            return True
        return False

    def close(self):
        try:
            self.watch.close()
        except Exception:
            pass
        self.pane = None
