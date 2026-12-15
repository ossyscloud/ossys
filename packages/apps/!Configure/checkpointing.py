"""The Checkpointing section's part of its pane: which session the start resumes, and the suspended sessions kept.

Suspend... on the OSSys menu keeps a session in /home/!Boot/snapshots/<name> (session.json, the memory volumes' files,
and the programs frozen exactly, sealed), wherever /home is kept; a start offers them on the page's card before the
desktop is shown, where they are resumed (the Filer's, !Filer/session.c). The section's own controls (Checkpointing.json:
sessions.keep, sessions.checkpoint) and this part's "At the start" (the option sessions.start) are stored at Set, as any
section's are, Cancel leaving them as they were and Default showing what OSSys starts with: "" offers the sessions kept
(Ask), "new" offers none (a new session starts), "resume <name>" resumes that one without the chooser (if it is no longer
kept, cannot be read or is being resumed elsewhere, the chooser is offered saying why; ?sessions in the address offers
the chooser whatever this says). All three are in Boot.json, so the start knows them before the desktop is drawn.

The list shows each session, what it was running, its size (every file of its directory, as the chooser shows it)
and whether a resume of it has begun somewhere (the marker "taken"). Delete (asked on the pane first) and Rename act at
once, as a button that does something does, not at Set: both are the Filer's (`filer session delete <name>`, `filer
session rename <old> <new>`, asked over its socket as the rest of Configure asks it), which also makes the start's
default follow a rename, and clears it when its session is deleted. A rename takes a name as Suspend does, refuses one
already kept and a session being resumed, and has the programs that carry on exactly sealed again for the new name by
the Wimp (session.reseal, which only the Filer is granted: the account's key reaches no program). It resumes nothing.
While the pane is open it watches system.home, so it shows the sessions once /home is connected.
"""

import json
import os
import re
import stat
import time

from ossys import wimp

import filer

HOME_OPTION = "system.home"
SNAPSHOTS = "/home/!Boot/snapshots"
START_OPTION = "sessions.start"
ASK, NEW = "Ask which to resume", "Start a new session"
# A session's name, as Suspend takes it (SESSION_NAME in packages/modules/src/wimp.ts), and at most 100 bytes.
NAME = re.compile(r"[^/.\x00-\x1f][^/\x00-\x1f]{0,99}")


def home_kept():
    """Whether /home is the user's storage, connected (only then are sessions kept)."""
    provider, _, rest = wimp.get_option(HOME_OPTION).partition(" ")
    return provider not in ("", "memory") and rest.startswith("online")


def size_text(n):
    """A size as the Filer says it (size_text in !Filer/util.c), so that the chooser and this pane show the same."""
    if n >= 10 << 30:
        return f"{n / (1 << 30):.1f}G"
    if n >= 10 << 20:
        return f"{n / (1 << 20):.1f}M"
    return f"{(n + 1023) // 1024}K"


def kept_size(where):
    """What a session keeps on storage: every file of its directory (nothing is shared between sessions), from the
    directory as listed (kept_size in !Filer/session.c)."""
    total = 0
    try:
        names = os.listdir(where)
    except OSError:
        return 0
    for n in names:
        path = os.path.join(where, n)
        try:
            st = os.lstat(path)
        except OSError:
            continue
        total += kept_size(path) if stat.S_ISDIR(st.st_mode) else st.st_size if stat.S_ISREG(st.st_mode) else 0
    return total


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
            made = int(kept.get("time", 0))
            tasks = [str(t) for t in kept.get("tasks", []) if isinstance(t, str)]
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        out.append({"name": name, "time": made, "when": time.strftime("%a %d %b %H:%M", time.localtime(made / 1000)) if made else "at a time not known",
                    "size": size_text(kept_size(where)), "tasks": tasks, "taken": os.path.exists(os.path.join(where, "taken")),
                    "exact": os.path.exists(os.path.join(where, "processes"))})
    return sorted(out, key=lambda s: s["time"], reverse=True)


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


def delete(name):
    """Deletes a session (the Filer does it, and the start no longer resumes it): None, or why not."""
    try:
        filer.ask("session", "delete", name)
    except OSError as e:
        return str(e) or "the Filer did not answer"
    return None


# What the pane shows before Set: the start's choice as stored ("", "new", "resume <name>"), the session chosen in the
# list, the one whose deletion is being asked about, why the last Delete or Rename failed; and the watch on system.home.
state = {"start": None, "selected": None, "asking": None, "said": "", "watch": None}


def reset():
    """The pane is opened: it shows what is stored, and watches for /home."""
    close()
    state["watch"] = wimp.watch_options([HOME_OPTION])


def close():
    """The pane is gone, or its settings stored or given up."""
    if state["watch"] is not None:
        try:
            state["watch"].close()
        except Exception:
            pass
    state.update({"start": None, "selected": None, "asking": None, "said": "", "watch": None})


def start_choices(kept):
    """The start's choices as (shown, stored): Ask, a new session, and each session kept (and the one stored, if it is not)."""
    out = [(ASK, ""), (NEW, "new")] + [(f"Resume '{s['name']}'", "resume " + s["name"]) for s in kept]
    if state["start"] and state["start"] not in [v for _, v in out]:
        out.append((f"Resume '{state['start'][7:]}'" + (" (no longer kept)" if home_kept() else ""), state["start"]))
    return out


def controls(defaults=False):
    """The part: At the start, then the sessions kept with Delete and Rename."""
    if defaults:
        state["start"] = ""
    if state["start"] is None:
        stored = wimp.get_option(START_OPTION)
        state["start"] = stored if stored == "new" or stored.startswith("resume ") else ""
    kept = sessions() if home_kept() else []
    choices = start_choices(kept)
    out = [{"kind": "heading", "label": "Starting"},
           {"kind": "choice", "name": "start", "label": "At the start", "value": next(s for s, v in choices if v == state["start"]),
            "options": [s for s, _ in choices]},
           {"kind": "label", "label": "Ask shows the sessions kept before the desktop. A session chosen here is resumed without asking, and kept "
            "after it is resumed; if it cannot be, the sessions are shown, saying why. To be shown them whatever this says, end the "
            "page's address with ?\u2060sessions."},
           {"kind": "heading", "label": "Sessions kept"}]
    if not home_kept():
        out.append({"kind": "label", "label": "/home is in memory now (or not connected): sessions are kept only in your storage (the Storage section)."})
        return out
    if not kept:
        out.append({"kind": "label", "label": "None kept."})
        return out
    for s in kept:
        taken = " A resume of it has begun elsewhere (or did not finish)." if s["taken"] else ""
        running = ("Running: " + ", ".join(s["tasks"]) + ".") if s["tasks"] else "Nothing to start again."
        exact = " Its programs carry on exactly where they can." if s["exact"] else ""
        out.append({"kind": "label", "label": f"{s['name']}: suspended {s['when']}, {s['size']}. {running}{taken}{exact}"})
    names = [s["name"] for s in kept]
    if state["selected"] not in names:
        state["selected"] = names[0]
    out.append({"kind": "choice", "name": "session", "label": "Session", "value": state["selected"], "options": names})
    if state["said"]:
        out.append({"kind": "label", "label": state["said"]})
    if state["asking"] in names:
        out += [{"kind": "label", "label": f"Delete the session '{state['asking']}'? Its files, and the programs kept with it, are deleted: it cannot be resumed afterwards."},
                {"kind": "button", "name": "session-keep", "label": "Cancel", "options": ["here"]},
                {"kind": "button", "name": "session-delete-now", "label": "Delete it", "options": ["here"]}]
    else:
        state["asking"] = None
        out += [{"kind": "field", "name": "new-name", "label": "New name", "value": ""},
                {"kind": "button", "name": "session-delete", "label": "Delete", "options": ["here"]},
                {"kind": "button", "name": "session-rename", "label": "Rename", "options": ["here"]}]
    return out


def handle(kind, what, values):
    """A control of the part changed or pressed, or /home connected: True if the pane is to be set out again."""
    values = dict(values)
    if kind == "option-changed":
        return what == HOME_OPTION and state["watch"] is not None
    if kind == "form-changed" and what == "start":
        state["start"] = dict((s, v) for s, v in start_choices(sessions() if home_kept() else [])).get(values.get("start"), state["start"])
        return False
    if kind == "form-changed" and what == "session":
        state["selected"] = values.get("session", state["selected"])
        state["asking"] = None
        return True
    if kind != "form-button" or what not in ("session-delete", "session-keep", "session-delete-now", "session-rename"):
        return False
    state["selected"] = values.get("session", state["selected"])
    state["said"] = ""
    known = [s["name"] for s in sessions()]
    if what == "session-delete":
        state["asking"] = state["selected"]
    elif what == "session-rename" and state["selected"] in known:
        new = values.get("new-name", "").strip()
        why = rename(state["selected"], new)
        if why:
            state["said"] = f"The session '{state['selected']}' was not renamed: {why}."
        else:
            # (The stored default follows it, the Filer's doing; so does the one shown, not yet Set.)
            if state["start"] == "resume " + state["selected"]:
                state["start"] = "resume " + new
            state["selected"] = new
        state["asking"] = None
    elif what == "session-delete-now" and state["asking"] in known:
        why = delete(state["asking"])
        if why:
            state["said"] = f"The session '{state['asking']}' could not be deleted: {why}."
        elif state["start"] == "resume " + state["asking"]:
            state["start"] = ""
        state["asking"] = None
    else:
        state["asking"] = None
    return True


def apply(values=None):
    """Set: the start's choice stored (only if it changed)."""
    if state["start"] is not None and wimp.get_option(START_OPTION) != state["start"]:
        wimp.set_option(START_OPTION, state["start"])
