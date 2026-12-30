"""Configure ▸ System's Personalities: the ways OSSys runs programs of different kinds, as two lists:
those enabled, with Disable, and those disabled, with Enable.

The list is the Personalities module's (every manifest in /usr/lib/personalities), less those for a group the user is
not in (a manifest's "group": RISC OS's and Linux's, whose system files are their groups'). A personality disabled is named in
the stored option personalities.off (comma-separated, kept in Boot.json): a program of its kind started from then on only
says it is turned off; one running carries on. POSIX is shown, and cannot be turned off: the system is built on it.

Below them, each listed personality that can be confined (a manifest of kind "confined" with a "reach") has a tick,
"Confine its programs", off unless the user ticks it (ADR 0138): the names ticked are the stored option
personalities.confined (comma-separated, in Boot.json, as personalities.off is: it must be known before any program of
the personality starts, so it is one of the system's settings, not the desktop's). It applies to programs started from
then on; those running keep how they started. Only personalities this user is listed are shown, so only those of the
groups the user is in.
"""

import grp
import json
import os

import ossys
from ossys import wimp

OPTION = "personalities.off"
CONFINE = "personalities.confined"
INTERFACE = "ossys:system/personalities@0.1"


def known():
    """The personalities as the module lists them: dicts of name, title, version, kind, on, may_be_off, recognises. [] if it is not there."""
    try:
        with ossys.lookup(INTERFACE) as p:
            return [q for q in p.list() if _mine(q["name"])]
    except (LookupError, ossys.Error, ossys.CallError, OSError):
        return []


def _mine(name):
    """Whether a personality is this user's to see: one whose manifest names a group (its system files are that
    group's, in /usr/systems) is listed only for the group's members."""
    try:
        with open(f"/usr/lib/personalities/{name}.json", encoding="utf-8") as f:
            group = json.load(f).get("group")
        return not group or grp.getgrnam(str(group)).gr_gid in os.getgroups()
    except KeyError:
        return False
    except (OSError, ValueError, AttributeError):
        return True


def confinable(name):
    """Whether a personality can be confined: its manifest says how (kind "confined", with a "reach")."""
    try:
        with open(f"/usr/lib/personalities/{name}.json", encoding="utf-8") as f:
            m = json.load(f)
        return m.get("kind") == "confined" and isinstance(m.get("reach"), dict)
    except (OSError, ValueError, AttributeError):
        return False


def _names(option):
    return [n.strip() for n in wimp.get_option(option).split(",") if n.strip()]


# What the pane shows before Set: the names turned off, the row chosen in each list, and the names to be confined.
state = {"off": None, "on-row": "", "off-row": "", "confined": None}


def reset():
    """The pane is opened, or its settings stored or given up: it shows what is stored again."""
    state.update({"off": None, "on-row": "", "off-row": "", "confined": None})


def close():
    """The pane is gone."""
    reset()


def _row(p):
    return f"{p['title']} ({p['version']}): {p['recognises']}" + ("" if p["may_be_off"] else " (always on)")


def controls(defaults=False):
    """The pane's part: the personalities enabled and those disabled, two lists, one above the other, with Disable and
    Enable between them. A button is greyed until a row it can act on is chosen (never POSIX's: the system is built on it)."""
    all_ = known()
    if defaults:
        state["off"] = set()
    if state["off"] is None:
        state["off"] = {p["name"] for p in all_ if not p["on"] and p["may_be_off"]}
    on = [p for p in all_ if p["name"] not in state["off"]]
    off = [p for p in all_ if p["name"] in state["off"]]
    for key, rows in (("on-row", on), ("off-row", off)):
        if state[key] not in [_row(p) for p in rows]:
            state[key] = ""
    can_disable = any(_row(p) == state["on-row"] and p["may_be_off"] for p in on)
    out = [{"kind": "heading", "label": "Personalities"},
           {"kind": "label", "label": "The kinds of program OSSys runs. One disabled refuses new programs of its kind; those running carry on."},
           {"kind": "radio", "name": "pers-on", "label": "Enabled", "value": state["on-row"], "options": [_row(p) for p in on]},
           {"kind": "button", "name": "pers-disable", "label": "Disable \u2193", "value": "" if can_disable else "disabled", "options": ["between"]},
           {"kind": "button", "name": "pers-enable", "label": "\u2191 Enable", "value": "" if state["off-row"] else "disabled", "options": ["between"]},
           {"kind": "radio", "name": "pers-off", "label": "Disabled", "value": state["off-row"], "options": [_row(p) for p in off]}]
    # Confinement (ADR 0138): one tick for each that can be confined, off unless the user chose it.
    can = [p for p in all_ if confinable(p["name"])]
    if defaults:
        state["confined"] = set()
    if state["confined"] is None:
        state["confined"] = set(_names(CONFINE))
    if can:
        out += [{"kind": "heading", "label": "Confinement"},
                {"kind": "label", "label": "A personality's programs reach what yours do. Confined, they reach only its own system files, /home, /tmp, the network, and what you open with them or drop on them. They can still read and change your files in /home, but not settings there whose names begin with a dot, nor an application's !Boot. Help has a page on it: Confinement. A change applies to programs started from now on; those running keep how they started."}]
        out += [{"kind": "tick", "name": f"pers-confine-{p['name']}", "label": f"{p['title']}: confine its programs",
                 "value": "on" if p["name"] in state["confined"] else "off", "options": []} for p in can]
    return out


def handle(kind, what, values):
    """A row chosen or a button of the two lists pressed. True if it was one of these (the pane is then set out again).
    (It watches no option.)"""
    values = dict(values)
    if kind == "form-changed" and what.startswith("pers-confine-") and state["confined"] is not None:
        # (Kept so the pane set out again shows it; stored at Set.)
        name = what[len("pers-confine-"):]
        (state["confined"].add if values.get(what) == "on" else state["confined"].discard)(name)
        return False
    if kind == "form-changed" and what in ("pers-on", "pers-off"):
        state["on-row" if what == "pers-on" else "off-row"] = values.get(what, "")
        return True
    if kind == "form-button" and what in ("pers-disable", "pers-enable") and state["off"] is not None:
        for p in known():
            if what == "pers-disable" and _row(p) == state["on-row"] and p["may_be_off"]:
                state["off"].add(p["name"])
            if what == "pers-enable" and _row(p) == state["off-row"]:
                state["off"].discard(p["name"])
        state["on-row"] = state["off-row"] = ""
        return True
    return False


def apply(values=None):
    """Stores the names turned off (only if that changed). Names the module does not list now are kept as they were."""
    listed = {p["name"] for p in known() if p["may_be_off"]}
    was = [n for n in wimp.get_option(OPTION).split(",") if n.strip()]
    now = state["off"] if state["off"] is not None else {n for n in was if n in listed}
    off = [n for n in was if n not in listed] + sorted(n for n in listed if n in now)
    if ",".join(off) != ",".join(was):
        wimp.set_option(OPTION, ",".join(off))
    # The names to be confined: as the ticks show (those of personalities not listed now kept as they were).
    can = {p["name"] for p in known() if confinable(p["name"])}
    values = dict(values or {})
    was = _names(CONFINE)
    now = {n for n in can if values.get(f"pers-confine-{n}", "on" if n in (state["confined"] if state["confined"] is not None else was) else "off") == "on"}
    kept = [n for n in was if n not in can] + sorted(now)
    if ",".join(kept) != ",".join(was):
        wimp.set_option(CONFINE, ",".join(kept))
    reset()
