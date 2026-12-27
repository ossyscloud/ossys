"""Configure ▸ Network's Tunnel part: a WireGuard tunnel (ADR 0114), the Net module's.

A standard WireGuard configuration file ([Interface] PrivateKey, Address, DNS, MTU; [Peer] PublicKey, PresharedKey,
Endpoint, AllowedIPs, PersistentKeepalive) is imported by its path: the Net module reads it, says what of it was not
used, and keeps it sealed in this browser (never in /home, Choices or a log; Log out forgets it); it is on if the
tunnel it replaces was, off otherwise. Tunnel on turns it on at once; New key makes a key pair in the Net module, whose
private key never leaves it, and shows the public key to give to the server. Help opens /apps/Docs/WireGuard.html. What this part does it does at once, as Checkpointing's Delete does: Set stores nothing of it.
This program holds a file's text only while it hands it over, and never a private key.
"""

import ossys

import helppage

INTERFACE = "ossys:tunnel/tunnel@0.2"
BROWSER = ("The tunnel carries programs' connections to the addresses in its AllowedIPs (IPv6 too, with an IPv6 Address "
           "and range), through the relay (it needs one), and their names while it has DNS servers; Browse fetches pages "
           "there by curl, through it. Programs' web requests made through OSSys (npm, Mail, apt and the rest) to those "
           "addresses go through it too, made by the service Carrier in place of the browser. A program's WebSocket to "
           "an address the tunnel carries is refused, never sent outside it (with 0.0.0.0/0, every one), and so is IPv6 "
           "with 0.0.0.0/0 and no IPv6 range. OSSys's own requests, and sites shown in Browse's Framed and Tab views, "
           "go as without it.")

state = {"said": "", "notes": [], "file": ""}
# Opens /apps/Docs/WireGuard.html (helppage.py), whatever the tunnel's state.
HELP = {"kind": "button", "name": "tunnel-help", "label": "Help", "options": ["here"]}


def reset():
    state.update({"said": "", "notes": []})


def close():
    reset()


def _tunnel():
    try:
        return ossys.lookup(INTERFACE)
    except LookupError:
        return None


def _status_line(s):
    if s["state"] == "none":
        return "No tunnel is set: import a WireGuard configuration file."
    if s["state"] == "failed" and not s["endpoint"]:
        return f"Not working. {s['message']}"  # (a kept tunnel held shut: it could not be read)
    age = s["handshake_age_ms"]
    shown = {"off": "Off", "idle": "On, not used yet", "connecting": "On, connecting", "up": "Up", "failed": "Not working"}.get(s["state"], s["state"])
    line = f"{shown}. Endpoint {s['endpoint']}; AllowedIPs {', '.join(s['allowed_ips'])}"
    line += f"; DNS {', '.join(s['dns'])}." if s["dns"] else "; no DNS (names are looked up outside the tunnel)."
    line += f" Last handshake: {'none yet' if age < 0 else f'{age // 1000} s ago'}; sent {s['sent']} bytes, received {s['received']}."
    return line + (f" {s['message']}" if s["message"] else "")


def controls(defaults=False):
    t = _tunnel()
    out = [{"kind": "heading", "label": "Tunnel (WireGuard)"}]
    if t is None:
        return out + [{"kind": "label", "label": "The tunnel is not there for Configure (the Net module's ossys:tunnel interface)."}, HELP]
    try:
        s = t.status()
        key = t.public_key()
    except (ossys.Error, ossys.CallError) as e:
        return out + [{"kind": "label", "label": f"The tunnel did not answer: {e}"}, HELP]
    finally:
        t.close()
    out += [{"kind": "label", "label": _status_line(s)},
            {"kind": "field", "name": "tunnel-file", "label": "Configuration file", "value": state["file"]},
            {"kind": "button", "name": "tunnel-import", "label": "Import", "options": ["here"]}]
    if s["state"] != "none":
        out.append({"kind": "tick", "name": "tunnel-on", "label": "Tunnel on", "value": "off" if s["state"] == "off" else "on"})
    out += [{"kind": "field", "name": "tunnel-public", "label": "Your public key", "value": key},
            {"kind": "button", "name": "tunnel-key", "label": "New key", "options": ["here"]},
            {"kind": "label", "label": "New key makes a key pair here: give the public key to the server (its [Peer] PublicKey). "
             "Its private key stays in this browser, and takes the place of the tunnel's."}]
    out += [{"kind": "label", "label": n} for n in state["notes"]]
    if state["said"]:
        out.append({"kind": "label", "label": state["said"]})
    out += [{"kind": "label", "label": BROWSER},
            {"kind": "button", "name": "tunnel-refresh", "label": "Refresh", "options": ["here"]},
            {"kind": "button", "name": "tunnel-forget", "label": "Forget the tunnel", "options": ["here"]}, HELP]
    return out


def handle(kind, what, values):
    """A control of the part changed or pressed: True if the pane is to be set out again."""
    values = dict(values)
    if what == "tunnel-help" and kind == "form-button":
        # (True, as for every button of the part: a button no part takes is Configure's own, and closes the pane.)
        helppage.open_page("WireGuard.html")
        return True
    if not what.startswith("tunnel-") or kind not in ("form-changed", "form-button") or what in ("tunnel-file", "tunnel-public"):
        if what == "tunnel-file":
            state["file"] = values.get("tunnel-file", "")
        return False
    t = _tunnel()
    if t is None:
        return False
    state["said"] = ""
    try:
        if what == "tunnel-on":
            on = str(values.get("tunnel-on", "")).lower() in ("on", "true", "1", "yes")
            t.set_on(on)
            state["said"] = "The tunnel is on: its handshake is made." if on else "The tunnel is off: its AllowedIPs go as without it."
        elif what == "tunnel-import":
            path = values.get("tunnel-file", "").strip()
            state["file"] = path
            try:
                with open(path, encoding="utf-8") as f:
                    text = f.read()
            except (OSError, UnicodeDecodeError) as e:
                state["said"] = f"'{path}' could not be read: {getattr(e, 'strerror', None) or e}" if path else "Give the whole path of a WireGuard configuration file (.conf)."
                return True
            state["notes"] = [f"Note: {n}" for n in t.import_config(text)]
            text = None
            state["said"] = ("Imported, off: tick Tunnel on to start it." if t.status()["state"] == "off"
                             else "Imported, and on, as the tunnel it replaces was.")
        elif what == "tunnel-key":
            t.new_key()
            state["said"] = "A new key pair is made: give the public key above to the server."
        elif what == "tunnel-forget":
            t.clear()
            state["notes"] = []
            state["said"] = "The tunnel and its key are forgotten."
    except ossys.Error as e:
        state["said"] = f"Not done: {e.code}."
    except ossys.CallError as e:
        state["said"] = f"The tunnel did not answer: {e}"
    finally:
        t.close()
    return True


def apply(values=None):
    """Set: nothing to store (the tunnel's buttons act at once, and the Net module keeps it)."""
    reset()
