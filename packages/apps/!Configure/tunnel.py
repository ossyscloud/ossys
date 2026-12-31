"""Configure ▸ Network's Tunnel part: the user's WireGuard tunnels (ADR 0114, 0191), the Net module's.

Several may be kept, each under a name of its own, one of them in use, which alone may be on. One is added from a
standard WireGuard configuration file, by its path, or typed in; the Net module reads it, says what of it was not used,
and keeps it sealed in this browser (never in /home, Choices or a log; Log out forgets them all). The first is off until
Tunnel on is ticked; going to another leaves the tunnel on or off as it was. A key pair is made in the Net module, whose
private key never leaves it, and its public key shown, to give to the server. Help opens /apps/Docs/WireGuard.html. What
this part does it does at once, as Checkpointing's Delete does: Set stores nothing of it.
This program holds a file's text only while it hands it over, and never a private key: none can be typed here.
"""

import os
import re

import ossys

import helppage

INTERFACE = "ossys:tunnel/tunnel@0.2"
SEVERAL = "ossys:tunnel/tunnels@0.4"
BROWSER = ("The tunnel carries programs' connections to the addresses in its AllowedIPs (IPv6 too, with an IPv6 Address "
           "and range), through the relay (it needs one), and their names while it has DNS servers; Browse fetches pages "
           "there by curl, through it. Programs' web requests made through OSSys (npm, Mail, apt and the rest) to those "
           "addresses go through it too, made by the service Carrier in place of the browser. A program's WebSocket to "
           "an address the tunnel carries is refused, never sent outside it (with 0.0.0.0/0, every one), and so is IPv6 "
           "with 0.0.0.0/0 and no IPv6 range. OSSys's own requests, and sites shown in Browse's Framed and Tab views, "
           "go as without it.")

# What is typed for a tunnel: the key of a configuration file, its section, and what the field is called.
TYPED = [("Address", "Interface", "Its address in the tunnel"), ("DNS", "Interface", "DNS servers"), ("MTU", "Interface", "MTU"),
         ("PublicKey", "Peer", "The server's public key"), ("Endpoint", "Peer", "Endpoint (host:port)"),
         ("AllowedIPs", "Peer", "AllowedIPs"), ("PersistentKeepalive", "Peer", "Keepalive (seconds)")]

# `shown`: the number of the tunnel whose name and keys are shown (0: the one in use); `typing`: None, "new", or the number
# of the one being changed, with what the fields hold in `typed`.
state = {"said": "", "notes": [], "file": "", "shown": 0, "typing": None, "typed": {}}
# Opens /apps/Docs/WireGuard.html (helppage.py), whatever the tunnel's state.
HELP = {"kind": "button", "name": "tunnel-help", "label": "Help", "options": ["here"]}


def reset():
    state.update({"said": "", "notes": [], "shown": 0, "typing": None, "typed": {}})


def close():
    reset()


def _handles():
    """The tunnel in force, and the user's own (two interfaces)."""
    t = None
    try:
        t = ossys.lookup(INTERFACE)
        return t, ossys.lookup(SEVERAL)
    except LookupError:
        if t is not None:
            t.close()
        return None, None


def _button(name, label):
    return {"kind": "button", "name": name, "label": label, "options": ["here"]}


def typed_text(values):
    """What was typed, as the text of a configuration file."""
    out = []
    for section in ("Interface", "Peer"):
        out.append(f"[{section}]")
        for key, where, _ in TYPED:
            value = " ".join(values.get(key, "").split())
            if where == section and value:
                out.append(f"{key} = {value}")
    return "\n".join(out) + "\n"


def typed_of(text):
    """The fields' values from the text of a configuration (which has no private key)."""
    out = {}
    for line in text.splitlines():
        key, eq, value = line.partition("=")
        if eq:
            out[key.strip()] = value.strip()
    return out


def _plain(why):
    """An error or a note about typed fields: without the lines of the file made of them."""
    return re.sub(r"^line \d+: | \(line \d+\)", "", why).replace("in the file", "typed")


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
    t, several = _handles()
    out = [{"kind": "heading", "label": "Tunnel (WireGuard)"}]
    if t is None:
        return out + [{"kind": "label", "label": "The tunnel is not there for Configure (the Net module's ossys:tunnel interface)."}, HELP]
    try:
        s = t.status()
        kept = several.kept()
        used = next((k for k in kept if k["chosen"]), None)
        shown = next((k for k in kept if k["id"] == state["shown"]), used)
        key = several.public_key_of(shown["id"]) if shown else ""
        waiting = several.public_key_of(0)
        session = t.session()["active"]
    except (ossys.Error, ossys.CallError) as e:
        return out + [{"kind": "label", "label": f"The tunnel did not answer: {e}"}, HELP]
    finally:
        t.close()
        several.close()
    held = s["state"] == "failed" and not s["endpoint"]
    line = _status_line(s)
    if session:
        line = "An application's, for now. " + line + (f" Yours, {used['name']}, is put aside until it ends." if used else "")
    elif used and len(kept) > 1:
        line = f"{used['name']}: {line}"
    out.append({"kind": "label", "label": line})
    if len(kept) > 1 and used and not session:
        out.append({"kind": "choice", "name": "tunnel-use", "label": "Tunnel in use", "value": used["name"], "options": [k["name"] for k in kept]})
    if s["state"] != "none":
        out.append({"kind": "tick", "name": "tunnel-on", "label": "Tunnel on", "value": "off" if s["state"] == "off" else "on"})
    if state["typing"] is not None:
        out += _typing(kept)
    else:
        if kept and not held:
            if len(kept) > 1:
                out += [{"kind": "heading", "label": "The tunnels kept"},
                        {"kind": "choice", "name": "tunnel-shown", "label": "Look at", "value": shown["name"], "options": [k["name"] for k in kept]},
                        {"kind": "label", "label": f"Endpoint {shown['endpoint']}."}]
            out += [{"kind": "field", "name": "tunnel-name", "label": "Name", "value": shown["name"]}, _button("tunnel-rename", "Rename"),
                    _button("tunnel-edit", "Change...")]
        if not held:
            out.append({"kind": "field", "name": "tunnel-public", "label": "Your public key", "value": key if kept else waiting})
            if not kept or (shown is used and not session):
                out += [_button("tunnel-key", "New key"),
                        {"kind": "label", "label": "New key makes a key pair here: give the public key to the server (its [Peer] PublicKey). "
                         "Its private key stays in this browser, and takes the place of the tunnel's."}]
        if kept:
            out.append(_button("tunnel-forget", "Forget the tunnel" if len(kept) == 1 or held or (session and shown is used) else "Forget this tunnel"))
            if not held:
                out.append({"kind": "heading", "label": "Another tunnel"})
        elif s["state"] != "none":
            out.append(_button("tunnel-forget", "Forget the tunnel"))
        out += [{"kind": "field", "name": "tunnel-file", "label": "Configuration file", "value": state["file"]}, _button("tunnel-import", "Import")]
        if not held:
            out.append(_button("tunnel-type", "Type one in..."))
        if kept and not held:
            out += [_button("tunnel-replace", f"Give {shown['name']} this file"), _button("tunnel-next", "Key for a new tunnel")]
            if waiting:
                out.append({"kind": "field", "name": "tunnel-waiting", "label": "Its public key", "value": waiting})
    out += [{"kind": "label", "label": n} for n in state["notes"]]
    if state["said"]:
        out.append({"kind": "label", "label": state["said"]})
    return out + [{"kind": "label", "label": BROWSER}, _button("tunnel-refresh", "Refresh"), HELP]


def _typing(kept):
    """The fields of a tunnel being typed in or changed."""
    new = state["typing"] == "new"
    name = next((k["name"] for k in kept if k["id"] == state["typing"]), "")
    out = [{"kind": "heading", "label": "A new tunnel" if new else f"Changing {name}"}]
    if new:
        out.append({"kind": "field", "name": "tunnel-t-Name", "label": "Name", "value": state["typed"].get("Name", "")})
    out += [{"kind": "field", "name": "tunnel-t-" + key, "label": label, "value": state["typed"].get(key, "")} for key, _, label in TYPED]
    out.append({"kind": "label", "label": "It uses the key made for a new tunnel, or else a new one, whose public key is then shown to give to the server. "
                "One with a private key or a preshared key of its own is imported from a file." if new
                else "It keeps its private key, and its preshared key if the server's public key is the same."})
    return out + [_button("tunnel-keep", "Add it" if new else "Change it"), _button("tunnel-leave", "Leave it")]


def _read(path):
    """A file's text, or None with why said."""
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except (OSError, UnicodeDecodeError) as e:
        state["said"] = f"'{path}' could not be read: {getattr(e, 'strerror', None) or e}" if path else "Give the whole path of a WireGuard configuration file (.conf)."
        return None


def _added(t, several, name, text, plain=lambda n: n):
    first = not several.kept()
    made = several.add(name, text)
    state["notes"] = [f"Note: {plain(n)}" for n in made["notes"]]
    state["shown"] = made["id"]
    # (While a session is on, the first is put aside for it, off.)
    state["said"] = (f"{made['name']} is kept, off, and is yours to use when the application's ends." if first and t.session()["active"]
                     else f"Imported, off: tick Tunnel on to start it. It is called {made['name']}." if first
                     else f"{made['name']} is kept. To use it, choose it as the tunnel in use.")


def handle(kind, what, values):
    """A control of the part changed or pressed: True if the pane is to be set out again."""
    values = dict(values)
    if what == "tunnel-help" and kind == "form-button":
        # (True, as for every button of the part: a button no part takes is Configure's own, and closes the pane.)
        helppage.open_page("WireGuard.html")
        return True
    if "tunnel-file" in values:
        state["file"] = values["tunnel-file"]
    for name, value in values.items():
        if name.startswith("tunnel-t-"):
            state["typed"][name.removeprefix("tunnel-t-")] = value
    acts = ("tunnel-on", "tunnel-use", "tunnel-shown")
    if not what.startswith("tunnel-") or not (kind == "form-button" or (kind == "form-changed" and what in acts)):
        return False
    t, several = _handles()
    if t is None:
        return False
    state["said"] = ""
    plain = state["typing"] is not None
    try:
        kept = several.kept()
        used = next((k for k in kept if k["chosen"]), None)
        shown = next((k for k in kept if k["id"] == state["shown"]), used)
        if what == "tunnel-on":
            on = str(values.get("tunnel-on", "")).lower() in ("on", "true", "1", "yes")
            t.set_on(on)
            state["said"] = "The tunnel is on: its handshake is made." if on else "The tunnel is off: its AllowedIPs go as without it."
        elif what in ("tunnel-use", "tunnel-shown"):
            picked = next((k for k in kept if k["name"] == values.get(what)), None)
            if picked:
                state["shown"] = picked["id"]
                state["notes"] = []
                if what == "tunnel-use" and not picked["chosen"]:
                    try:
                        several.choose(picked["id"])
                        state["said"] = (f"{picked['name']} is in use, off." if t.status()["state"] == "off"
                                         else f"{picked['name']} is in use, and on. What was open through the one before has ended.")
                    except ossys.Error as e:
                        if not any(k["chosen"] and k["id"] == picked["id"] for k in several.kept()):
                            raise
                        state["said"] = f"{picked['name']} is in use, and on, but its handshake could not be started: {e.code}."
        elif what == "tunnel-import":
            path = values.get("tunnel-file", "").strip()
            text = _read(path)
            if text is None:
                return True
            if t.status()["state"] == "failed" and not t.status()["endpoint"]:
                # (One held shut: the file takes its place, on.)
                state["notes"] = [f"Note: {n}" for n in t.import_config(text)]
                state["said"] = "Imported, and on, as the tunnel it replaces was."
            else:
                _added(t, several, os.path.basename(path).removesuffix(".conf")[:40], text)
        elif what == "tunnel-replace" and shown:
            text = _read(values.get("tunnel-file", "").strip())
            if text is not None:
                state["notes"] = [f"Note: {n}" for n in several.change(shown["id"], text)]
                state["said"] = f"{shown['name']} is changed to what the file has."
        elif what == "tunnel-type":
            state.update({"typing": "new", "typed": {}, "notes": []})
        elif what == "tunnel-edit" and shown:
            state.update({"typing": shown["id"], "typed": typed_of(several.text(shown["id"])), "notes": []})
        elif what == "tunnel-leave":
            state.update({"typing": None, "typed": {}})
        elif what == "tunnel-keep":
            text = typed_text(state["typed"])
            if state["typing"] == "new":
                _added(t, several, state["typed"].get("Name", ""), text, _plain)
                state["said"] = state["said"].replace("Imported", "Added")
            else:
                state["notes"] = [f"Note: {_plain(n)}" for n in several.change(state["typing"], text)]
                state["said"] = "It is changed."
            state.update({"typing": None, "typed": {}})
        elif what == "tunnel-rename" and shown:
            several.rename(shown["id"], values.get("tunnel-name", ""))
            state["said"] = "It is renamed."
        elif what == "tunnel-key":
            if used:
                t.new_key()
            else:
                several.next_key()
            state["said"] = "A new key pair is made: give the public key above to the server."
        elif what == "tunnel-next":
            several.next_key()
            state["said"] = "A key pair is made for the next tunnel added whose file has no PrivateKey: give its public key above to the server."
        elif what == "tunnel-forget":
            state["notes"] = []
            if shown and len(kept) > 1 and not shown["chosen"]:
                several.remove(shown["id"])
                state["said"] = f"{shown['name']} and its key are forgotten."
            else:
                # (The only one, one held shut, or an application's: all there is of it, what was kept for the application too.)
                if len(kept) > 1 and shown and shown["endpoint"] and not t.session()["active"]:
                    several.remove(shown["id"])
                else:
                    t.clear()
                rest = next((k for k in several.kept() if k["chosen"]), None)
                state["said"] = "The tunnel and its key are forgotten." + (f" {rest['name']} is in use now, off." if rest else "")
            state["shown"] = 0
    except ossys.Error as e:
        state["said"] = f"Not done: {_plain(str(e.code)) if plain else e.code}."
    except ossys.CallError as e:
        state["said"] = f"The tunnel did not answer: {e}"
    finally:
        t.close()
        several.close()
    return True


def apply(values=None):
    """Set: nothing to store (the tunnel's buttons act at once, and the Net module keeps it)."""
    reset()
