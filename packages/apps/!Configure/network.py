"""Configure ▸ Network's own part of its pane: what OSSys Helper, the app on the user's computer, gives of it (helper.py, where it is
paired), then the tunnels (tunnel.py). Like the tunnels' buttons, the one here acts at once."""

from ossys import wimp

import helper
import tunnel

CLAIM, WAKE = "configure-network", "network:helper"
state = {"claim": None}


def reset():
    if state["claim"] is None:
        state["claim"] = wimp.claim_files([CLAIM])
    helper.watch("network", lambda: wimp.offer_file(WAKE, CLAIM))
    tunnel.reset()


def close():
    helper.unwatch("network")
    if state["claim"] is not None:
        state["claim"].close()
        state["claim"] = None
    tunnel.close()


def controls(defaults=False):
    return [{"kind": "heading", "label": "This computer, by OSSys Helper"},
            *({"kind": "label", "label": w} for w in helper.service("network", "With OSSys Helper, OSSys's programs reach the internet from this computer, in place of the site's relay.")),
            helper.button("helper-open"), *tunnel.controls(defaults)]


def handle(kind, what, values):
    """A control of the part changed or pressed, or WAKE: True if the pane is to be set out again."""
    if what == WAKE:
        return True
    if kind == "form-button" and what == "helper-open":
        helper.open_section()
        return True
    return tunnel.handle(kind, what, values)


def apply(values=None):
    """Set: nothing to store here (the button acts at once)."""
    tunnel.apply(values)
