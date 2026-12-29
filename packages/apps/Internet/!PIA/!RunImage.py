#!/bin/python
"""!PIA: the VPN of Private Internet Access, on OSSys's own WireGuard tunnel (ADR 0162). Not made or endorsed by
Private Internet Access.

Its window signs in (a user name and password, used once for a token and forgotten), chooses a region, connects and
disconnects, and shows whether it is connected, the region, the address PIA gave, the last handshake and, with Take
connections in ticked, the port PIA forwards. pialib.py asks PIA's servers; the tunnel is the Net module's
(ossys:tunnel), whose session this program sets: the key pair is made there and its private key never comes here, and
the user's own WireGuard tunnel is put aside meanwhile and put back by Disconnect.

Fail closed. Once connected, whatever goes wrong (the server forgets the key, the relay is lost, the sign-in runs out)
leaves the tunnel in force, refusing what it would carry; only Disconnect ends it. This program registers a new key when
the handshakes stop, trying less and less often. A first connection that does not come up is undone.

Kept: the token, the server connected to and the forwarded port's signature, sealed in this browser by the Net module
(keep-ticket), forgotten by Sign out and Log out. The region and the tick are options. Requests are made by a thread, one
job at a time, so that the window answers meanwhile.
"""

import json
import os
import subprocess
import sys
import threading
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import ossys  # noqa: E402
import pialib as p  # noqa: E402
from ossys import net, toolbox, wimp  # noqa: E402

HELP = "/apps/Docs/PIA.html"
CLAIM = "pia-app"
# With no handshake for this long the tunnel is lost: WireGuard makes one every two minutes while anything (a
# keepalive, here) is sent, and gives a session up after three.
LOST_MS = 200_000
UP_SECONDS = 25
AGAIN = (5, 15, 30, 60, 120, 300)  # seconds before each try at registering anew
NOT_ENDORSED = "This application is OSSys's own: it is not made or endorsed by Private Internet Access."


class Tunnel:
    """The Net module's tunnel interface, looked up again if the module has been loaded again."""

    def __init__(self):
        self.handle = None

    def __getattr__(self, method):
        def call(*args):
            for again in (True, False):
                try:
                    self.handle = self.handle or ossys.lookup("ossys:tunnel/tunnel@0.3")
                    return getattr(self.handle, method)(*args)
                except LookupError:
                    raise p.PiaError("OSSys's tunnel is not there for this program.") from None
                except ossys.Error as e:
                    raise p.PiaError(f"The tunnel said: {p.show(e.code, 400)}.") from None
                except ossys.CallError:
                    self.handle = None
                    if not again:
                        raise p.PiaError("The tunnel did not answer: the Net module may be starting again.") from None
        return call


class Job(threading.Thread):
    """Work that waits for the network, away from the window's thread. `done` is called there with what it gave."""

    def __init__(self, saying, work, done):
        super().__init__(daemon=True)
        self.saying, self.work, self.finished, self.cancelled = saying, work, done, threading.Event()
        self.value, self.error = None, None
        self.start()

    def run(self):
        try:
            self.value = self.work(self)
        except p.PiaError as e:
            self.error = e
        except Exception as e:  # (a fault of ours: its kind alone, since its text could hold anything)
            self.error = p.PiaError(f"Something went wrong here ({type(e).__name__}).")


class Pia:
    def __init__(self):
        self.place = p.Place(os.environ.get("PIA_STAND_IN"))
        self.title = "PIA (a stand-in, not the real service)" if self.place.stand_in else "PIA"
        self.tunnel, self.tb = Tunnel(), toolbox.load(os.path.join(APP, "Res"))
        self.claim = wimp.claim_files([CLAIM])
        self.window = self.form = self.job = None
        self.boxes, self.shown = {}, None
        self.regions, self.note = [], ""
        self.region = wimp.get_option("pia.region", "")
        self.wanted = wimp.get_option("pia.forward", "off") == "on"
        self.status = {"state": "none", "endpoint": "", "handshake_age_ms": -1, "message": ""}
        self.session = {"active": False, "aside": "", "forward": 0, "taken": 0}
        self.tries, self.next_try, self.next_bind, self.port_note, self.lost, self.looked = 0, 0, 0, "", False, 0
        self.asking = None  # (since when a handshake has been waited for)
        self.forget()
        self.load_ticket()

    # -- What is kept --

    def forget(self):
        self.token, self.until, self.server, self.region_name, self.address, self.gateway, self.port = "", 0, None, "", "", None, None

    def load_ticket(self):
        try:
            raw = bytes(self.tunnel.ticket())
            d = json.loads(raw) if raw else {}
            if d.get("mark") != self.place.mark:  # (another place's token: never sent to this one)
                return
            self.token, self.until, self.region_name, self.address, self.gateway = d["token"], d["until"], d["region"], d["address"], d["gateway"]
            self.server = p.Server(*d["server"]) if d["server"] else None
            self.port = p.Port(*d["port"]) if d["port"] else None
        except (p.PiaError, ValueError, KeyError, TypeError, AttributeError):
            self.forget()

    def keep(self):
        d = {"mark": self.place.mark, "token": self.token, "until": self.until, "region": self.region_name, "address": self.address,
             "gateway": self.gateway, "server": [self.server.ip, self.server.name] if self.server else None,
             "port": [self.port.payload, self.port.signature] if self.port else None}
        self.tunnel.keep_ticket(json.dumps(d).encode() if self.token else b"")

    def signed_in(self):
        return bool(self.token) and time.time() < self.until

    # -- Small things --

    def say(self, message):
        self.tb.say(p.show(message, 600))

    def confirm(self, message, button, done):
        box = wimp.create_box("Message from PIA", message, None, ["Cancel", button])
        self.boxes[box.id()] = lambda index: done() if index == 1 else None

    def notify(self, summary, body):
        try:
            wimp.notify(summary, body, 1)
        except (ossys.Error, ossys.CallError):
            pass

    def help(self):
        if not wimp.offer_file(HELP, "html"):
            subprocess.Popen(["/bin/browse", HELP], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def begin(self, saying, work, done):
        if self.job:
            return False
        self.job = Job(saying, work, done)
        self.render()
        return True

    def chosen(self):
        return next((r for r in self.regions if r.id == self.region), self.regions[0] if self.regions else None)

    # -- The window --

    def show(self):
        if self.window is None:
            self.window = wimp.create_document(self.title)
            self.window.set_help("PIA: sign in, choose a region, and connect. Everything programs send then goes through the tunnel.")
            self.shown = None
        else:
            getattr(self.window, "raise")()
        self.look()
        self.render()
        self.need_regions()

    def connected(self):
        return self.session["active"] and self.status["state"] == "up" and 0 <= self.status["handshake_age_ms"] < LOST_MS

    def headline(self):
        s, active = self.status["state"], self.session["active"]
        if self.connected():
            return "Connected"
        if not active:
            return "Not connected"
        if s == "off":
            return "Switched off in Configure: connections go outside the tunnel"
        return "Not working: connections are refused, not sent outside the tunnel" if self.lost or s == "failed" else "Connecting: connections wait or are refused meanwhile"

    def body(self):
        active, rows = self.session["active"], []
        if active:
            age = self.status["handshake_age_ms"]
            ago = "none yet" if age < 0 else f"{age // 1000} s ago" if age < 120_000 else f"{age // 60_000} minutes ago"
            rows = [("Region", self.region_name or "not known"), ("Address PIA gave", self.address or "not known"), ("Last handshake", ago)]
            if self.wanted:
                n = self.session["forward"]
                rows.append(("Port forwarded", f"{n}: connections to it reach the program here that listens on port {n} on every address "
                             f"({self.session['taken']} so far)" if n else self.port_note or "none yet"))
        parts = [f"<h2>{p.esc(self.headline())}</h2>"]
        if rows:
            parts.append("<table>" + "".join(f"<tr><td><b>{p.esc(k)}</b></td><td>{p.html.escape(p.show(v, 300))}</td></tr>" for k, v in rows) + "</table>")
        if self.job or self.note:
            parts.append(f"<p>{p.html.escape(p.show(self.job.saying if self.job else self.note, 600))}</p>")
        if self.session["aside"]:
            parts.append(f"<p>Your own WireGuard tunnel (to {p.esc(self.session['aside'])}) is put aside. Disconnect puts it back as it was.</p>")
        if not self.signed_in():
            parts.append("<p>" + ("The sign-in has run out: PIA's last a day. " if self.token else "")
                         + "Sign in with your PIA user name and password. They are used once, for a token, and not kept.</p>")
        if not active:
            parts.append("<p>Connected, everything programs here send to the internet goes through PIA's server, and is refused while that "
                         "does not work. OSSys's own requests, and sites in Browse's Framed and Tab views, go as without it.</p>")
        return "".join(parts) + f"<p><small>{NOT_ENDORSED}</small></p>"

    def render(self):
        if self.window is None:
            return
        busy, active, here = "disabled" if self.job else "", self.session["active"], self.chosen()
        controls = [{"kind": "button", "name": "sign", "label": "Sign out" if self.signed_in() else "Sign in...", "value": busy}]
        if self.regions:
            controls.append({"kind": "choice", "name": "region", "label": "Region", "value": here.name, "options": [r.name for r in self.regions]})
        ready = self.signed_in() and self.regions and not self.job
        controls.append({"kind": "button", "name": "connect", "label": "Change region" if active else "Connect", "value": "" if ready else "disabled"})
        controls += [{"kind": "button", "name": "disconnect", "label": "Disconnect", "value": "" if active or (self.job and self.job.saying.startswith("Connecting")) else "disabled"},
                     {"kind": "tick", "name": "forward", "label": "Take connections in", "value": "on" if self.wanted else "off"},
                     {"kind": "button", "name": "help", "label": "Help"}]
        body = self.body()
        old, self.shown = self.shown or (None, None), (controls, body)
        if old[0] != controls:
            wimp.set_toolbar(self.window, controls)
        if old[1] != body:
            self.window.set_document(body, "/pia/doc", "")

    # -- Signing in and out --

    def sign_in(self):
        if self.form is not None:
            return getattr(self.form, "raise")()
        self.form = wimp.create_form(f"Sign in - {self.title}", [
            {"kind": "heading", "label": "Sign in to Private Internet Access" + (" (a stand-in)" if self.place.stand_in else "")},
            {"kind": "field", "name": "user", "label": "User name", "value": ""},
            {"kind": "field", "name": "password", "label": "Password", "value": "", "options": ["secret"]},
            {"kind": "label", "label": "They are sent to PIA once, for a token good for a day, and neither is kept. The token is kept sealed in "
                                       "this browser until you sign out. " + NOT_ENDORSED},
            {"kind": "button", "name": "cancel", "label": "Cancel"},
            {"kind": "button", "name": "go", "label": "Sign in"}])

    def finish_sign_in(self):
        values = dict(self.form.get_values())
        user, password = values.get("user", "").strip(), values.get("password", "")
        if not user or not password:
            return self.say("Give your PIA user name and password.")

        def work(job):
            need_relay()
            token = p.sign_in(self.place, user, password)
            return token, self.regions or p.regions(self.place)

        def done(job):
            if job.error:
                self.note = str(job.error)
                return self.say(job.error)
            self.token, self.regions = job.value
            self.until, self.note = time.time() + p.TOKEN_SECONDS, "Signed in."
            self.next_try = self.tries = 0
            self.keep()
        if self.begin("Signing in...", work, done):
            self.form.close()
            self.form = None

    def sign_out(self):
        def go():
            if self.job:  # (begun since the question was asked: it holds the token, and would connect after this)
                return self.say("PIA is busy: try again in a moment.")
            if self.session["active"] and not self.end():
                return
            self.forget()
            self.keep()
            self.note = "Signed out."
            self.refresh()
        self.confirm("Sign out of PIA? The token kept here is forgotten" + (", and PIA is disconnected: connections then go outside its tunnel." if self.session["active"] else "."), "Sign out", go)

    def need_regions(self):
        if self.signed_in() and not self.regions and not self.job:
            def done(job):
                self.regions, self.note = job.value or [], str(job.error or self.note)
            self.begin("Fetching PIA's list of regions...", lambda job: need_relay() or p.regions(self.place), done)

    # -- Connecting --

    def connect(self):
        region = self.chosen()
        if not region or not self.signed_in() or self.job:
            return self.show()
        self.look()
        go = lambda: self.connect_to(region.servers[:p.SERVERS_TRIED], region.name)  # noqa: E731
        if self.session["active"] and not self.connected() and self.status["state"] != "off":
            return self.say("The tunnel is not working, so another region cannot be reached without going outside it. Disconnect first (connections then "
                            "go outside the tunnel), then connect.")
        if not self.session["active"] and self.status["state"] != "none":
            return self.confirm(f"You have a WireGuard tunnel of your own, to {p.show(self.status['endpoint'])}, set in Configure. While PIA is connected it is put "
                                "aside, not lost: Disconnect puts it back as it is now.", "Connect", go)
        go()

    def connect_to(self, servers, name, again=False):
        """Registers a key with the first of `servers` that answers, and makes the tunnel of it."""
        token, fresh = self.token, not self.session["active"]

        def work(job):
            need_relay()
            for n, server in enumerate(servers):
                public = self.tunnel.session_key()
                try:
                    config, mine, gateway = p.add_key(self.place, server, token, public)
                    break
                except p.Unreachable:
                    if n == len(servers) - 1 or job.cancelled.is_set():
                        raise
            if job.cancelled.is_set():
                raise p.PiaError("Not connected.")
            try:
                self.tunnel.set_session(config)
                until = time.monotonic() + UP_SECONDS
                while True:
                    s = self.tunnel.status()
                    if s["state"] == "up":
                        return server, mine, gateway
                    if s["state"] == "failed" or time.monotonic() > until or job.cancelled.is_set():
                        raise p.PiaError("Not connected." if job.cancelled.is_set() else f"The tunnel to {server.name} did not come up"
                                         + (f" ({p.show(s['message'], 300)})." if s["message"] else "."))
                    time.sleep(0.3)
            except p.PiaError as e:
                if not fresh:
                    raise p.PiaError(f"{e} Connections are still refused, not sent outside the tunnel.") from None
                # (Undone, so that nothing half set is left: the user was never told that it was on.)
                self.tunnel.end_session()
                raise p.PiaError(f"{e} Everything is as it was before.") from None

        def done(job):
            if job.error:
                if isinstance(job.error, p.SignInAgain):
                    self.until = 0
                self.note = str(job.error)
                if again:
                    self.next_try = time.monotonic() + AGAIN[min(self.tries, len(AGAIN) - 1)]
                    self.tries += 1
                elif not job.cancelled.is_set():
                    self.say(job.error)
                self.refresh_keep()
                return
            self.server, self.address, self.gateway = job.value
            self.region_name, self.note, self.tries, self.next_bind, self.asking = name, "", 0, 0, None
            if self.lost:
                self.lost = False
                self.notify("PIA is connected again", f"A new key was registered with {name}.")
            self.keep()
        self.begin(f"Connecting to {name}...", work, done)

    def refresh_keep(self):
        try:
            self.keep()
        except p.PiaError:
            pass

    def end(self):
        try:
            self.tunnel.end_session()
        except p.PiaError as e:
            self.say(e)
            return False
        self.lost, self.tries, self.port_note = False, 0, ""
        self.server, self.address, self.gateway = None, "", None
        self.refresh_keep()
        return True

    def disconnect(self):
        if self.job:
            self.job.cancelled.set()  # (a first connection undoes itself; what is in force is ended when the job is)
            if self.session["active"]:
                self.job.finished = lambda job: self.disconnect()
            return
        if self.session["active"] and self.end():
            self.note = "Disconnected."
        self.refresh()

    # -- A port forwarded --

    def set_wanted(self, on):
        self.wanted = on
        wimp.set_option("pia.forward", "on" if on else "off")
        self.port_note, self.next_bind = "", 0
        if not on:
            self.close_port()
        self.refresh()

    def close_port(self):
        if self.session["forward"]:
            try:
                self.tunnel.set_forward(0)
            except p.PiaError as e:
                self.say(e)

    def forward(self):
        """Has the port bound at the server (a new one asked for when there is none, or it is refused), then taken in here."""
        server, gateway, token, port = self.server, self.gateway, self.token if self.signed_in() else "", self.port

        def work(job):
            nonlocal port
            if not gateway:
                raise p.PiaError("PIA's server gave no address to ask for a port at.")
            if port and port.lasts():
                try:
                    p.bind(self.place, server, gateway, port)
                    return port
                except p.Refused:
                    pass
            if not token:
                raise p.PiaError("The sign-in has run out: sign in again for a port.")
            port = p.signature(self.place, server, gateway, token)
            p.bind(self.place, server, gateway, port)
            return port

        def done(job):
            now = time.monotonic()
            try:
                if job.error:
                    raise job.error
                self.port = job.value
                if self.wanted and self.session["active"]:
                    self.tunnel.set_forward(self.port.number)
                self.next_bind, self.port_note = now + p.REBIND_SECONDS, ""
                self.keep()
            except p.PiaError as e:
                # (Not renewed: PIA lets it go within the quarter hour, so it is closed here too.)
                self.port_note, self.next_bind = f"none: {e}", now + 60
                self.close_port()
        self.begin("Asking PIA for a port..." if not self.session["forward"] else "Renewing the port...", work, done)

    # -- Watching --

    def look(self):
        try:
            self.status, self.session = self.tunnel.status(), self.tunnel.session()
        except p.PiaError as e:
            self.note = str(e)
        self.looked = time.monotonic()
        # (With nothing using it, a tunnel whose first handshake is never answered goes on asking, and does not fail.)
        self.asking = (self.asking or self.looked) if self.session["active"] and self.status["state"] == "connecting" and self.status["handshake_age_ms"] < 0 else None

    def refresh(self):
        self.look()
        self.render()

    def tick(self):
        """What is due: a finished job, how the tunnel stands, a new key or a port renewed."""
        if self.job and not self.job.is_alive():
            job, self.job = self.job, None
            try:
                job.finished(job)
            except p.PiaError as e:
                self.note = str(e)
            self.look()
        now = time.monotonic()
        if now - self.looked >= 3:
            self.look()
        if self.session["active"] and not self.job:
            state, age = self.status["state"], self.status["handshake_age_ms"]
            if state == "idle":  # (after a reload: the handshake is made now, not at the first use)
                try:
                    self.tunnel.set_on(True)
                except p.PiaError:
                    pass
                self.look()
            elif state == "failed" or age >= LOST_MS or (self.asking and now - self.asking > UP_SECONDS):
                self.recover(now)
            elif self.connected():
                self.lost = False
                if self.wanted and self.server and now >= self.next_bind:
                    self.forward()
        self.render()

    def recover(self, now):
        if not self.lost:
            self.lost = True
            self.next_try = max(self.next_try, now)
            self.notify("PIA is not working", "Connections are refused, not sent outside its tunnel, while a new key is registered.")
        if not self.server:
            self.note = "Disconnect, then connect again."
        elif not self.signed_in():
            self.note = "The sign-in has run out, and PIA's sign-in cannot be reached through a tunnel that does not work. Disconnect (connections then go outside it), sign in, and connect again."
        elif now >= self.next_try:
            self.connect_to([self.server], self.region_name, again=True)

    # -- Desktop events --

    def quit(self):
        def leave():
            self.close_port()
            raise SystemExit(0)
        if not self.session["active"]:
            leave()
        self.confirm("Quit PIA, leaving it connected? Nothing then renews the connection: if PIA's server forgets it, connections are refused until PIA is opened "
                     "again. A port taken in is closed now. To leave the tunnel, press Disconnect first.", "Quit", leave)

    def button(self, name):
        if name == "sign":
            self.sign_out() if self.signed_in() else self.sign_in()
        elif name in ("connect", "disconnect", "help"):
            getattr(self, name)()

    def changed(self, name):
        values = dict(self.window.get_values())
        if name == "region":
            self.region = next((r.id for r in self.regions if r.name == values.get("region")), self.region)
            wimp.set_option("pia.region", self.region)
        elif name == "forward":
            self.set_wanted(str(values.get("forward", "")).lower() in ("on", "true", "1", "yes"))

    def handle(self, event):
        e = self.tb.event(event)
        if e is None:
            return
        kind, target = event["kind"], event["target"]
        if e.name:
            {"main": self.show, "connect": self.connect, "disconnect": self.disconnect, "help": self.help, "quit": self.quit}.get(e.name, lambda: None)()
        elif kind == "file-offered":
            self.show()
        elif kind == "box-choice" and target in self.boxes:
            self.boxes.pop(target)(event["index"])
        elif self.form is not None and target == self.form.id():
            if kind == "form-button" and event["text"] == "go":
                self.finish_sign_in()
            elif kind in ("close-request", "window-closed") or (kind == "form-button" and event["text"] == "cancel"):
                form, self.form = self.form, None
                if kind != "window-closed":
                    form.close()
        elif self.window is not None and target == self.window.id():
            if kind == "form-button":
                self.button(event["text"])
            elif kind == "form-changed":
                self.changed(event["text"])
            elif kind == "close-request":
                window, self.window = self.window, None
                window.close()
            elif kind == "window-closed":
                self.window = None

    def wait(self):
        """How long may be slept, in ms: not long while a job runs or the window counts, for ever with nothing to watch."""
        if self.job:
            return 200
        return 3000 if self.window is not None else 15_000 if self.session["active"] else -1

    def main_loop(self):
        while True:
            event = wimp.poll(self.wait())
            try:
                if event["kind"] != "none":
                    self.handle(event)
                self.tick()
            except p.PiaError as e:
                self.say(e)


def need_relay():
    """PIA's servers are reached by TLS of our own and by UDP, which a page cannot send: both need the relay."""
    try:
        there = net.status()["transport"] == "relay"
    except net.NetError:
        there = False
    if not there:
        raise p.PiaError("PIA needs the network relay (ossys-netd, or this site's), and there is none now: see Configure > Network.")


def main():
    # If PIA is already running, it shows its window and this one has nothing to do.
    if wimp.offer_file("/", CLAIM):
        return
    app = Pia()
    app.show()
    app.main_loop()


if __name__ == "__main__":
    main()
