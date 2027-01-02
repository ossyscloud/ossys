"""Configure ▸ Usage's own part of its pane: whether OSSys Helper, the app on the user's computer, tells how busy the whole of that
computer is (ADR 0204; it is paired in helper.py's section). The rest of the section is /apps/Utilities/!Usage's own (UsageSection.json)."""

from ossys import wimp

import helper

CLAIM, WAKE = "configure-usage", "usage:answered"
state = {"claim": None}


def reset():
    if state["claim"] is None:
        state["claim"] = wimp.claim_files([CLAIM])
    helper.watch("usage", lambda: wimp.offer_file(WAKE, CLAIM))


def close():
    helper.unwatch("usage")
    if state["claim"] is not None:
        state["claim"].close()
        state["claim"] = None


def controls(defaults=False):
    words = helper.service("usage", "With OSSys Helper, Usage shows your whole computer. Without it, only how busy OSSys itself keeps the processor: a browser tells nothing of the graphics card's use.")
    return [{"kind": "heading", "label": "The whole computer, by OSSys Helper"}, *({"kind": "label", "label": w} for w in words), helper.button("usage-helper")]


def handle(kind, what, values):
    """A control of the part pressed, or WAKE: True if the pane is to be set out again."""
    if kind == "form-button" and what == "usage-helper":
        helper.open_section()
        return True
    return what == WAKE


def apply(values=None):
    """Set: nothing to store here (the button acts at once)."""
