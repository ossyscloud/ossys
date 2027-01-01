"""Configure ▸ Usage's own part of its pane: pairing with OSSys Helper, the app on the user's computer, for how busy the whole of
that computer is (ADR 0204). The rest of the section is /apps/Utilities/!Usage's own (UsageSection.json)."""

from ossys import wimp

import helppage
import pairing

CLAIM, WAKE = "configure-usage", "usage:answered"
state = {"pairing": None, "claim": None}


def reset():
    if state["claim"] is None:
        state["claim"] = wimp.claim_files([CLAIM])
    if state["pairing"] is None:
        state["pairing"] = pairing.Pairing("usage", lambda: wimp.offer_file(WAKE, CLAIM))


def close():
    for what in state:
        if state[what] is not None:
            state[what].close()
            state[what] = None


def _button(name, label):
    return {"kind": "button", "name": name, "label": label, "options": ["here"]}


def controls(defaults=False):
    asked = state["pairing"]
    words = ["With OSSys Helper, the app for Windows 11, Usage shows your whole computer. Without it, only how busy OSSys itself keeps the processor.",
             "A browser tells nothing of the graphics card's use, so without the app there is no figure for it."]
    if asked.asking:
        buttons = [_button("usage-cancel", "Stop asking")]
    else:
        buttons = [_button("usage-pair", "Pair again" if asked.paired() else "Pair")]
    words += asked.words()
    return [{"kind": "heading", "label": "OSSys Helper on this computer"}, *({"kind": "label", "label": w} for w in words),
            *buttons, _button("usage-help", "About OSSys Helper")]


def handle(kind, what, values):
    """A control of the part pressed, or WAKE: True if the pane is to be set out again."""
    if what == WAKE:
        return True
    if kind != "form-button" or not what.startswith("usage-"):
        return False
    if what == "usage-pair":
        state["pairing"].ask()
    elif what == "usage-cancel":
        state["pairing"].cancel()
    elif what == "usage-help":
        helppage.open_page("Helper.html")
    return True


def apply(values=None):
    """Set: nothing to store here (the buttons act at once)."""
