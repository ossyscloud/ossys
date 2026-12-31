"""Configure ▸ Network's own part of its pane: OSSys Helper, the app on the user's computer (ADR 0199), then the tunnels
(tunnel.py).

Pair asks the app; the number the app shows is shown here too, and the user says yes in the app's window, not here. The
Net module does the asking, and keeps the token the app gives sealed in this browser: this program never has it. Only
this program may ask it to (its interface is granted to Configure alone), and only at the button. The asking waits in a
thread, which offers WAKE when there is something to show. Like the tunnels' buttons, these act at once.
"""

import threading

import ossys
from ossys import wimp

import helppage
import tunnel

INTERFACE = "ossys:helper/pairing@0.2"
CLAIM, WAKE = "configure-helper", "helper:answered"

# `turn`: which asking this is, so that what an older one still says is not shown.
state = {"said": "", "asking": False, "number": "", "turn": 0, "claim": None}


def _call(what):
    """Does `what` with the interface; None where it is not there."""
    try:
        h = ossys.lookup(INTERFACE)
    except LookupError:
        return None
    try:
        return what(h)
    finally:
        h.close()


def reset():
    state.update({"said": "", "asking": False, "number": "", "turn": state["turn"] + 1})
    if state["claim"] is None:
        state["claim"] = wimp.claim_files([CLAIM])
    tunnel.reset()


def close():
    state["turn"] += 1
    if state["asking"]:
        _call(lambda h: h.cancel())
    if state["claim"] is not None:
        state["claim"].close()
        state["claim"] = None
    tunnel.close()


def _ask(turn):
    """Asks the app, and waits for the user's answer there."""
    def tell(**now):
        if turn == state["turn"]:
            state.update(now)
            wimp.offer_file(WAKE, CLAIM)

    def work(h):
        tell(number=h.pair(), said="")
        h.outcome()
        tell(asking=False, number="", said="Paired. OSSys's programs now use this computer's connection.")

    try:
        _call(work)
    except ossys.Error as e:
        tell(asking=False, number="", said=str(e.code))
    except ossys.CallError as e:
        tell(asking=False, number="", said=f"The Net module did not answer: {e}")


def _button(name, label):
    return {"kind": "button", "name": name, "label": label, "options": ["here"]}


def controls(defaults=False):
    out = [{"kind": "heading", "label": "OSSys Helper on this computer"}]
    label = lambda text: {"kind": "label", "label": text}
    try:
        s = _call(lambda h: h.status())
    except (ossys.Error, ossys.CallError) as e:
        s, state["said"] = None, f"The Net module did not answer: {e}"
    if s is None:
        out.append(label(state["said"] or "It is not there for Configure (the Net module's ossys:helper interface)."))
    elif state["asking"]:
        out += ([label(f"OSSys Helper asks about this site, and shows the number {state['number']}. If its window shows the same number, press Yes there.")] if state["number"]
                else [label("Asking OSSys Helper. If the browser asks whether this site may reach this computer (or apps on this device), allow it.")])
        out.append(_button("helper-cancel", "Stop asking"))
    else:
        if state["said"]:
            out.append(label(state["said"]))
        if s["paired"]:
            out += [label(f"Paired with this browser. {s['message']}"), _button("helper-pair", "Pair again"), _button("helper-forget", "Forget")]
        else:
            out += [label("An app for Windows 11 that connects OSSys's programs to the internet from this computer, in place of the site's relay. Start it, then press Pair."), _button("helper-pair", "Pair")]
    out.append(_button("helper-help", "About OSSys Helper"))
    return out + tunnel.controls(defaults)


def handle(kind, what, values):
    """A control of the part changed or pressed, or WAKE: True if the pane is to be set out again."""
    if what == WAKE:
        return True
    if not what.startswith("helper-") or kind != "form-button":
        return tunnel.handle(kind, what, values)
    if what == "helper-help":
        helppage.open_page("Helper.html")
    elif what == "helper-pair" and not state["asking"]:
        state.update({"asking": True, "number": "", "said": "", "turn": state["turn"] + 1})
        threading.Thread(target=_ask, args=(state["turn"],), daemon=True).start()
    elif what == "helper-cancel":
        state.update({"asking": False, "number": "", "said": "It was left off.", "turn": state["turn"] + 1})
        _call(lambda h: h.cancel())
    elif what == "helper-forget":
        try:
            _call(lambda h: h.forget())
            state["said"] = "Forgotten, here and in OSSys Helper if it is running."
        except (ossys.Error, ossys.CallError) as e:
            state["said"] = f"Not done: {e}"
    return True


def apply(values=None):
    """Set: nothing to store here (the buttons act at once)."""
    state["said"] = ""
    tunnel.apply(values)
