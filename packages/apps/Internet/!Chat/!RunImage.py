#!/bin/python
r"""!Chat: a chat client. Its first protocol is Mattermost; its core (chatlib.py) knows no one service,
so another (mattermost.py's neighbour) can be added without a new application.

Chat sits on the icon bar while it runs. A click on its icon opens the Chat window: the server and
the state of the connection along the top, then the team's channels in three parts (Unread,
Channels, Direct messages), each with its unread count and mentions (@n). A click on a channel
opens it in a window of its own: its posts, a day at a time, the newest at the bottom, live as they
come; the field along the top sends what is typed with Return (or Send). A post's time is a link
to its menu: Reply in thread (a thread window, which posts into the thread), React (common emoji, or
a shortcode typed), Edit..., Delete and Copy text. A reaction's count adds or takes away one's own
reaction; "n replies" opens the thread. Older fetches the page before. Files dropped on a channel's
window are sent with what is typed; a file of a post is saved by a click on its name (a save box),
never opened or run. Pictures (the server's own thumbnails of files posted, checked to be PNG, JPEG,
GIF or WebP) are shown in a channel opened before, and not the first time: Show pictures shows them.

Signing in: the server's address, and either a personal access token or a user name and password
(with the code of the account's authenticator app, if it has one). The token is kept in this
program's memory only: quitting signs out, and nothing of it, or of a password, is written to a file,
to a log, or to a command line. The address, the user name and the way chosen are kept as options.

The way to the server: from a browser page a Mattermost server answers only if its administrator
has allowed this site's address (AllowCorsFrom); with the network helper (ossys-netd, or the site's
relay) any server. Chat tries the browser first and then the helper, and says which it uses and why;
with neither, it says what the administrator can set.

The server's events (a WebSocket) are read by a thread of their own, which wakes this one by offering
itself a pseudo-file ("chat:wake", of the type this program claims), so the program waits for the
desktop and the server in one wait. A lost connection is opened again (1 s, doubling to 30 s), and
what changed meanwhile is fetched.

Everything from the server goes into a document only through chatlib.esc or chatlib.render, and a
link's target is a number into a table kept here (Document.href), never text from a message.
"""

import os
import subprocess
import sys
import time

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import chatlib as c  # noqa: E402
import mattermost as mm  # noqa: E402
import ossys  # noqa: E402
from ossys import net, toolbox, wimp  # noqa: E402

esc = c.esc
RES = os.path.join(APP, "Res")
# Links in a document are whole numbers made whole against this: "/chatapp/12" is place 12 in a table.
BASE = "/chatapp/doc"
CLAIM = "chat-app"
WAKE = "chat:wake"
HELP = "/apps/Docs/Chat.html"
ROUTES = {"Automatic": "automatic", "Browser only": "browser", "Network helper only": "relay"}
HOW = ("Personal access token", "Password")
# Channels whose pictures are shown (opened here before), kept as an option: at most this many.
OPENED_MOST = 300
TYPING_SECONDS = 6
_started = []


def start(argv):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    for p in _started[:]:
        if p.poll() is not None:
            _started.remove(p)
    _started.append(subprocess.Popen(argv, cwd="/home", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True))


# ---- Windows ----

class Window:
    """Something on the desktop this app owns, which events are sent to."""

    def __init__(self, app, window):
        self.app, self.window, self.id = app, window, window.id()
        app.windows[self.id] = self

    def button(self, name): pass
    def changed(self, name): pass
    def link(self, text): pass
    def menu(self, text): pass
    def key(self, key): pass
    def drop(self, paths): pass
    def focused(self): pass
    def close_request(self): self.close()

    def closed(self):
        self.app.windows.pop(self.id, None)

    def close(self):
        self.closed()
        try:
            self.window.close()
        except (ossys.Error, ossys.CallError):
            pass

    def front(self):
        try:
            getattr(self.window, "raise")()
        except (AttributeError, ossys.Error, ossys.CallError):
            pass

    def values(self):
        return dict(self.window.get_values())


class Document(Window):
    """A document window whose links are a table of actions."""

    def __init__(self, app, title):
        super().__init__(app, wimp.create_document(title))
        self.window.set_style("sans-serif", 14, False)
        self.links = {}

    def href(self, label, action, menu=None):
        """HTML for a link that runs `action`; `label` must already be HTML (escaped)."""
        n = len(self.links) + 1
        self.links[n] = (action, menu)
        return f'<a href="{n}">{label}</a>'

    def entry(self, text):
        head, _, n = text.rpartition("/")
        return self.links.get(int(n)) if head == "/chatapp" and n.isdigit() else None

    def link(self, text):
        found = self.entry(text)
        if found:
            found[0]()

    def menu(self, text):
        found = self.entry(text)
        if found and found[1]:
            found[1]()
        else:
            self.popup()

    def popup(self): pass

    def web_link(self, url, label):
        """A link from a post (an http: or https: address, checked by chatlib): opened in a tab of the host browser."""
        return self.href(label, lambda: self.app.open_web(url))


class Main(Document):
    """The Chat window: the server, and the team's channels."""

    def __init__(self, app):
        super().__init__(app, "Chat")
        self.window.set_help("Chat: the channels of the team, with unread counts. Click one to open it.")

    def toolbar(self):
        a = self.app
        on = bool(a.account)
        controls = [{"kind": "button", "name": "signin", "label": "Sign out" if on else "Sign in..."}]
        if on:
            if len(a.teams) > 1:
                controls.append({"kind": "choice", "name": "team", "label": "Team", "value": a.team_name(),
                                 "options": [t["name"] for t in a.teams]})
            controls += [{"kind": "button", "name": "refresh", "label": "Refresh"},
                         {"kind": "field", "name": "person", "label": "Message", "value": ""},
                         {"kind": "button", "name": "direct", "label": "Find"}]
        wimp.set_toolbar(self.window, controls)

    def channel_link(self, ch):
        a = self.app
        mark = {"public": "~ ", "private": "\U0001F512 ", "direct": "@ ", "group": "@ "}.get(ch.kind, "")
        label = esc(mark + ch.name)
        if ch.unread or ch.mentions:
            label = f"<b>{label}</b>"
        extra = (f" ({ch.unread})" if ch.unread else "") + (f" <mark>@{ch.mentions}</mark>" if ch.mentions else "")
        return f"<li>{self.href(label, lambda: a.open_channel(ch.id))}{extra}</li>"

    def render(self):
        self.links = {}
        a = self.app
        if not a.account:
            parts = ["<h2>Chat</h2><p>Chat talks to a <b>Mattermost</b> server: its channels, direct messages and threads, "
                     "live as they are written.</p>",
                     f"<p>{self.href('Sign in...', a.sign_in)} &nbsp; {self.href('Help', a.help)}</p>",
                     "<p><small>A Mattermost server answers a page of another site, as OSSys is to it, only if its administrator "
                     "has allowed this site's address (AllowCorsFrom). Through the network helper (ossys-netd, or this site's "
                     "relay) any server can be reached. Chat tries both, and says which it uses.</small></p>"]
        else:
            chans = sorted(a.channels.values(), key=lambda ch: ch.name.lower())
            unread = [ch for ch in chans if ch.unread or ch.mentions]
            rooms = [ch for ch in chans if ch.kind in ("public", "private")]
            people = [ch for ch in chans if ch.kind in ("direct", "group")]
            parts = [f"<h3>{esc(a.team_name())}</h3>"]
            for title, group in (("Unread", unread), ("Channels", rooms), ("Direct messages", people)):
                if group:
                    parts.append(f"<h4>{title}</h4><ul>{''.join(self.channel_link(ch) for ch in group)}</ul>")
            if not chans:
                parts.append("<p>You are in no channels of this team.</p>")
        self.window.set_document("".join(parts), BASE, "")
        self.toolbar()
        self.window.set_status(a.status_line())

    def button(self, name):
        a = self.app
        if name == "signin":
            a.sign_out() if a.account else a.sign_in()
        elif name == "refresh":
            a.refresh()
        elif name in ("direct", "person"):
            a.find_person(self.values().get("person", ""))

    def changed(self, name):
        if name == "team":
            self.app.choose_team(self.values().get("team", ""))

    def key(self, key):
        if key == "F5":
            self.app.refresh()

    def popup(self):
        self.app.icon_menu(self)

    def closed(self):
        super().closed()
        self.app.main = None


class ChannelView(Document):
    """One channel (`root` empty) or one thread in it: its posts, and a field to write in."""

    def __init__(self, app, channel, root=""):
        self.app, self.channel, self.root = app, channel, root
        super().__init__(app, self.title())
        self.window.set_help("A channel: type in the field along the top and press Return to send. A post's time gives its "
                             "menu. Files dropped here are sent.")
        self.pictures = False
        self.thread = {}       # a thread's posts (id -> post), oldest first by `order`
        self.order = []
        self.anchor = "#end"
        self.typed = ""

    def title(self):
        ch = self.app.channels.get(self.channel)
        name = c.one_line(ch.name if ch else "Channel", 60)
        return f"Thread in {name} - Chat" if self.root else f"{name} - Chat"

    def posts(self):
        if self.root:
            return [self.thread[p] for p in self.order]
        ch = self.app.channels.get(self.channel)
        return [ch.posts[p] for p in ch.order[-c.SHOWN_MOST:]] if ch else []

    def toolbar(self):
        ch = self.app.channels.get(self.channel)
        controls = [{"kind": "field", "name": "message", "label": "", "value": self.typed},
                    {"kind": "button", "name": "send", "label": "Reply" if self.root else "Send"}]
        if not self.root:
            controls.append({"kind": "button", "name": "older", "label": "Older", "value": "" if ch and ch.older else "disabled"})
        controls.append({"kind": "button", "name": "pictures", "label": "Hide pictures" if self.pictures else "Show pictures"})
        wimp.set_toolbar(self.window, controls)

    def render(self, at=None):
        self.links = {}
        a = self.app
        posts = self.posts()
        parts, last_day, budget = [], "", [c.PICTURES_MOST]
        if not self.root:
            ch = a.channels.get(self.channel)
            if ch and ch.older and len(ch.order) <= c.SHOWN_MOST:
                parts.append(f"<p><small>{self.href('Older posts...', a.older_for(self))}</small></p>")
        for p in posts:
            d = c.day(p.at)
            if d != last_day:
                parts.append(f"<h4>{esc(d)}</h4>")
                last_day = d
            parts.append(self.post_html(p, budget))
        if not posts:
            parts.append("<p><i>Nothing has been written here yet.</i></p>")
        parts.append('<p id="end"></p>')
        self.window.set_document("".join(parts), BASE, at or self.anchor)
        self.anchor = "#end"
        self.status()

    def post_html(self, p, budget):
        a = self.app
        acct = a.account
        who = acct.user(p.user).shown() if acct else "someone"
        time_link = self.href(esc(c.when(p.at)), lambda: a.post_menu(self, p), lambda: a.post_menu(self, p))
        head = f"<b>{esc(who)}</b> <small>{time_link}{' (edited)' if p.edited else ''}</small>"
        if p.kind.startswith("system_"):
            return f'<div id="p{p.id}"><p><small><i>{esc(c.one_line(p.text, 400))}</i> {time_link}</small></p></div>'
        body = c.render(p.text, self.web_link, acct.me.name if acct and acct.me else "")
        extra = []
        if p.root and not self.root:
            extra.append(f"<small>{self.href('in a thread', lambda: a.open_thread(self.channel, p.root))}</small>")
        for f in p.files:
            shown = a.picture(f) if (self.pictures and f.picture and budget[0] > 0) else None
            if shown:
                budget[0] -= len(shown)
                extra.append(f'<p><img src="{shown}" alt="{esc(f.name)}"></p>')
            extra.append(f"<p>{self.href(esc(f.name), lambda f=f: a.save_file(f))} <small>({esc(c.size(f.size))})</small></p>")
        if p.reactions:
            mine = acct.me.id if acct and acct.me else ""
            bits = []
            for name, users in sorted(p.reactions.items()):
                label = esc(c.emoji(name)) + f" {len(users)}"
                if mine in users:
                    label = f"<b>{label}</b>"
                bits.append(self.href(label, lambda name=name, p=p: a.toggle_reaction(p, name)))
            extra.append("<p><small>" + " &nbsp; ".join(bits) + "</small></p>")
        if p.replies and not p.root and not self.root:
            words = "1 reply" if p.replies == 1 else f"{p.replies} replies"
            extra.append(f"<p><small>{self.href(words, lambda: a.open_thread(self.channel, p.id))}</small></p>")
        return f'<div id="p{p.id}"><p>{head}</p>{body}{"".join(extra)}</div>'

    def status(self, note=""):
        a = self.app
        ch = a.channels.get(self.channel)
        typing = []
        if ch and a.account:
            now = time.monotonic()
            for uid, (until, root) in list(ch.typing.items()):
                if until > now and uid != a.account.me.id and (root == self.root or not self.root):
                    typing.append(a.account.user(uid).shown())
        if typing:
            note = (", ".join(typing[:3]) + (" is" if len(typing) == 1 else " are") + " typing...") + (f"  {note}" if note else "")
        self.window.set_status(note or ("" if a.connected else a.connection))

    def remember(self):
        self.typed = self.values().get("message", self.typed)
        return self.typed

    def button(self, name):
        a = self.app
        if name in ("send", "message"):
            a.send(self, self.remember())
        elif name == "older":
            a.older_for(self)()
        elif name == "pictures":
            self.pictures = not self.pictures
            self.remember()
            self.toolbar()
            self.render(at=self.where())

    def where(self):
        try:
            return str(int(self.window.scroll_position()))
        except (ossys.Error, ossys.CallError, TypeError, ValueError):
            return "#end"

    def changed(self, name):
        if name == "message":
            self.app.typing(self)

    def drop(self, paths):
        self.app.attach(self, paths)

    def focused(self):
        self.app.seen(self)

    def popup(self):
        tb = self.app.tb
        tb.entry("view-menu", "pictures", ticked=self.pictures)
        tb.entry("view-menu", "older", greyed=bool(self.root))
        self.app.show_menu("view-menu", self)

    def chosen(self, entry):
        a = self.app
        if entry == "pictures":
            self.button("pictures")
        elif entry == "older":
            a.older_for(self)()
        elif entry == "read":
            a.seen(self, force=True)
        elif entry == "refresh":
            a.reload_view(self)

    def closed(self):
        super().closed()


# ---- The application ----

class Chat:
    def __init__(self):
        self.windows, self.boxes, self.saves, self.main, self.form = {}, {}, {}, None, None
        self.account, self.events, self.route = None, None, None
        self.teams, self.team, self.channels = [], "", {}
        self.connected, self.connection, self.note, self.lost = False, "", "", False
        self.focus = None
        self.thumbs = {}
        self.menu_for = (None, None)
        self.dirty, self.dirty_main = set(), False
        self.tb = toolbox.load(RES)
        self.claim = wimp.claim_files([CLAIM])
        self.opened = [x for x in wimp.get_option("chat.opened", "").split() if mm.good_id(x)]
        self.limit = 0

    # -- Small things --

    def option(self, name, otherwise=""):
        return (wimp.get_option(name) or otherwise).strip()

    def say(self, message):
        self.tb.say(c.show(message))

    def confirm(self, message, button, done):
        box = wimp.create_box("Message from Chat", message, None, ["Cancel", button])
        self.boxes[box.id()] = lambda index, text: done() if index == 1 else None

    def show_menu(self, name, win, row=None):
        self.menu_for = (win, row)
        self.tb.show_menu(name, win.window.id() if win else None)

    def open_web(self, url):
        try:
            wimp.open_url(url)
        except (ossys.Error, ossys.CallError):
            self.say(f"Could not open {url}")

    def help(self):
        try:
            start(["/bin/browse", HELP])
        except OSError as e:
            self.say(f"Could not open the help page: {c.show(e.strerror or e)}.")

    def status_line(self):
        if not self.account:
            return self.note
        bits = [f"Signed in as {self.account.me.name} on {self.route.http.host}."]
        bits.append(self.connection or self.route.note)
        if self.note:
            bits.append(self.note)
        return " ".join(b for b in bits if b)

    def failed(self, e):
        if isinstance(e, c.SignedOut):
            return self.signed_out(str(e))
        self.say(c.show(e))

    def busy(self, note):
        if self.main:
            self.main.window.set_status(note or self.status_line())

    def team_name(self):
        return next((t["name"] for t in self.teams if t["id"] == self.team), "")

    def views(self, channel=None):
        return [w for w in self.windows.values() if isinstance(w, ChannelView) and (channel is None or w.channel == channel)]

    # -- Showing --

    def show_main(self):
        if self.main is None:
            self.main = Main(self)
        else:
            self.main.front()
        self.main.render()

    def icon_menu(self, win=None):
        self.tb.entry("icon-menu", "sign-in", greyed=bool(self.account))
        self.tb.entry("icon-menu", "sign-out", greyed=not self.account)
        self.show_menu("icon-menu", win)

    # -- Signing in and out --

    def sign_in(self):
        if self.account:
            return self.show_main()
        if self.form is not None:
            return self.form.front()
        how = self.option("chat.how", HOW[0])
        route = self.option("chat.route", "Automatic")
        controls = [
            {"kind": "heading", "label": "Sign in to a Mattermost server"},
            {"kind": "field", "name": "server", "label": "Server", "value": self.option("chat.server")},
            {"kind": "choice", "name": "how", "label": "With", "value": how if how in HOW else HOW[0], "options": list(HOW)},
            {"kind": "field", "name": "token", "label": "Personal access token", "value": "", "options": ["secret"]},
            {"kind": "field", "name": "user", "label": "User name or email", "value": self.option("chat.user")},
            {"kind": "field", "name": "password", "label": "Password", "value": "", "options": ["secret"]},
            {"kind": "field", "name": "code", "label": "MFA code (if your account has one)", "value": ""},
            {"kind": "choice", "name": "route", "label": "Connection", "value": route if route in ROUTES else "Automatic", "options": list(ROUTES)},
            {"kind": "label", "label": "The token or password is kept in Chat's memory only: quitting signs out. A personal access "
                                       "token is made in Mattermost's Profile > Security, where the server's administrator allows it."},
            {"kind": "button", "name": "help", "label": "Help"},
            {"kind": "button", "name": "cancel", "label": "Cancel"},
            {"kind": "button", "name": "go", "label": "Sign in"},
        ]
        self.form = SignInForm(self, wimp.create_form("Sign in - Chat", controls))

    def finish_sign_in(self, v):
        """The sign-in form's values: the way to the server found, then the account signed in. False (said why) if not."""
        try:
            base = c.check_server(v.get("server", ""))
            how = v.get("how", HOW[0])
            self.busy(f"Looking for {base}...")
            route = c.choose_route(base, mm.Mattermost.probe, ROUTES.get(v.get("route", ""), "automatic"))
            account = mm.Mattermost(base, route)
            self.busy("Signing in...")
            if how == HOW[1]:
                if not v.get("user", "").strip() or not v.get("password", ""):
                    raise c.ChatError("Give the user name (or email address) and the password.")
                account.sign_in_password(v.get("user", ""), v.get("password", ""), v.get("code", ""))
            else:
                if not v.get("token", "").strip():
                    raise c.ChatError("Paste the personal access token (made in Mattermost's Profile > Security).")
                account.sign_in_token(v.get("token", ""))
        except c.ChatError as e:
            self.busy("")
            self.say(e)
            return False
        finally:
            v.pop("password", None)
            v.pop("token", None)
        # (Names, never secrets, are kept for next time.)
        wimp.set_option("chat.server", base)
        wimp.set_option("chat.how", how)
        wimp.set_option("chat.route", v.get("route", "Automatic"))
        if how == HOW[1]:
            wimp.set_option("chat.user", v.get("user", "").strip())
        self.account, self.route, self.note = account, route, ""
        self.connection = route.note
        try:
            self.teams = self.account.teams()
            wanted = self.option("chat.team")
            self.team = next((t["id"] for t in self.teams if t["name"] == wanted), self.teams[0]["id"] if self.teams else "")
            self.load_channels()
        except c.ChatError as e:
            self.failed(e)
        self.start_events()
        self.show_main()
        return True

    def start_events(self):
        relay = self.route.http.route == "relay"

        def websocket(url):
            # Through the relay (a header of our own makes the Net module carry it there): no Origin, as any server takes.
            return net.websocket(url, headers={"User-Agent": c.USER_AGENT}, timeout=30) if relay else net.websocket(url, timeout=30)
        account = self.account
        self.events = c.Events(lambda: account.open_events(websocket), lambda: wimp.offer_file(WAKE, CLAIM)).start()
        self.connected, self.lost = False, False

    def sign_out(self):
        if not self.account:
            return
        self.confirm(f"Sign out of {self.route.http.host}? Chat's windows of it close; the posts stay on the server.", "Sign out",
                     lambda: self.signed_out(""))

    def signed_out(self, why):
        if self.events:
            self.events.stop()
            self.events = None
        if self.account:
            self.account.sign_out()
        for w in self.views():
            w.close()
        self.account, self.route, self.teams, self.team, self.channels, self.thumbs = None, None, [], "", {}, {}
        self.connected, self.connection = False, ""
        self.note = f"Signed out: {why}" if why else "Signed out."
        if self.main:
            self.main.render()
        if why:
            self.say(f"{why} Sign in again to go on.")

    # -- Teams and channels --

    def load_channels(self):
        if not self.team:
            self.channels = {}
            return
        fresh = {ch.id: ch for ch in self.account.channels(self.team)}
        for cid, ch in fresh.items():
            old = self.channels.get(cid)
            if old:
                ch.posts, ch.order, ch.loaded, ch.older, ch.typing = old.posts, old.order, old.loaded, old.older, old.typing
        # (Open windows keep their channels, though another team's.)
        for w in self.views():
            if w.channel not in fresh and w.channel in self.channels:
                fresh[w.channel] = self.channels[w.channel]
        self.channels = fresh

    def choose_team(self, name):
        tid = next((t["id"] for t in self.teams if t["name"] == name), "")
        if tid and tid != self.team:
            self.team = tid
            wimp.set_option("chat.team", name)
            try:
                self.load_channels()
            except c.ChatError as e:
                return self.failed(e)
            self.main.render()

    def refresh(self):
        if not self.account:
            return
        try:
            self.busy("Fetching the channels...")
            self.load_channels()
            for w in self.views():
                self.reload_view(w, show=False)
        except c.ChatError as e:
            self.failed(e)
        self.render_all()

    def open_channel(self, cid):
        ch = self.channels.get(cid)
        if not ch or not self.account:
            return
        for w in self.views(cid):
            if not w.root:
                return w.front()
        w = ChannelView(self, cid)
        # Pictures: not in a channel opened here for the first time; in one opened before.
        w.pictures = cid in self.opened
        if cid not in self.opened:
            self.opened = (self.opened + [cid])[-OPENED_MOST:]
            wimp.set_option("chat.opened", " ".join(self.opened))
        try:
            self.busy(f"Fetching {ch.name}...")
            if not ch.loaded:
                posts = self.account.posts(cid)
                for p in posts:
                    ch.add(p)
                ch.loaded, ch.older = True, len(posts) >= c.PAGE
        except c.ChatError as e:
            w.close()
            return self.failed(e)
        w.toolbar()
        w.render()
        self.focus = w.id
        self.seen(w, force=True)
        self.busy("")

    def open_thread(self, cid, root):
        if not self.account or not mm.good_id(root):
            return
        for w in self.views(cid):
            if w.root == root:
                return w.front()
        w = ChannelView(self, cid, root)
        w.pictures = cid in self.opened
        try:
            for p in self.account.thread(root):
                w.thread[p.id] = p
            w.order = sorted(w.thread, key=lambda pid: w.thread[pid].at)
        except c.ChatError as e:
            w.close()
            return self.failed(e)
        w.toolbar()
        w.render()

    def reload_view(self, w, show=True):
        """Fetches a window's posts again (after the connection was lost, or Refresh)."""
        try:
            if w.root:
                for p in self.account.thread(w.root):
                    w.thread[p.id] = p
                w.order = sorted(w.thread, key=lambda pid: w.thread[pid].at)
            else:
                ch = self.channels.get(w.channel)
                if ch:
                    fresh = self.account.posts(w.channel)
                    ids = {p.id for p in fresh}
                    # (Posts deleted meanwhile go; the newest page is put in place of what was had of it.)
                    if fresh:
                        for pid in [pid for pid in ch.order if ch.posts[pid].at >= fresh[0].at and pid not in ids]:
                            ch.remove(pid)
                    for p in fresh:
                        ch.add(p)
        except c.ChatError as e:
            return self.failed(e)
        if show:
            w.render()

    def older_for(self, w):
        def go():
            ch = self.channels.get(w.channel)
            if not ch or w.root or not ch.older or not ch.first():
                return
            try:
                first = ch.first()
                posts = self.account.posts(w.channel, before=first.id)
            except c.ChatError as e:
                return self.failed(e)
            for p in posts:
                ch.add(p)
            ch.older = len(posts) >= c.PAGE
            w.remember()
            w.toolbar()
            w.render(at=f"#p{first.id}")
        return go

    def seen(self, w, force=False):
        """A channel's window is in front: its posts are read (told to the server if there were any unread)."""
        self.focus = w.id
        ch = self.channels.get(w.channel)
        if not ch or not self.account or w.root:
            return
        if ch.unread or ch.mentions or force:
            ch.unread = ch.mentions = 0
            try:
                self.account.mark_read(ch.id)
            except c.ChatError as e:
                return self.failed(e)
            self.dirty_main = True
            self.render_all()

    def find_person(self, words):
        if not self.account:
            return
        words = words.strip().lstrip("@")
        if not words:
            return self.say("Type part of a person's user name in Message, then Find.")
        try:
            found = [u for u in self.account.find_people(words, self.team) if u.id != self.account.me.id]
        except c.ChatError as e:
            return self.failed(e)
        if not found:
            return self.say(f"No one's user name begins '{c.one_line(words, 40)}'.")
        if len(found) == 1:
            return self.direct_with(found[0])
        entries = [{"name": str(n), "text": c.one_line(u.shown() + (f" ({u.full})" if u.full else ""), 60), "event": "direct-with"}
                   for n, u in enumerate(found[:30])]
        self.tb.set_entries("people-menu", entries)
        self.show_menu("people-menu", self.main, found[:30])

    def direct_with(self, user):
        try:
            ch = self.account.direct(user.id)
        except c.ChatError as e:
            return self.failed(e)
        if ch.id not in self.channels:
            self.channels[ch.id] = ch
            self.dirty_main = True
        self.render_all()
        self.open_channel(ch.id)

    # -- Writing --

    def send(self, w, text):
        if not self.account or not text.strip():
            return
        try:
            post = self.account.send(w.channel, text, w.root)
        except c.ChatError as e:
            return self.failed(e)
        w.typed = ""
        w.toolbar()
        self.take_post(post, mine=True)
        self.render_all()

    def typing(self, w):
        """The field is being typed in: the others in the channel are told, at most every few seconds."""
        now = time.monotonic()
        if self.events and self.account and now - getattr(w, "told", 0) > TYPING_SECONDS / 2:
            w.told = now
            message = self.account.typing_message(w.channel, w.root)
            if message:
                self.events.send(message)

    def attach(self, w, paths):
        if not self.account:
            return
        if not self.limit:
            self.limit = self.account.file_limit()
        ids, refused = [], []
        for path in paths:
            try:
                st = os.stat(path)
                if not os.path.isfile(path):
                    refused.append(f"{path}: not a file")
                    continue
                if st.st_size > self.limit:
                    refused.append(f"{path}: {c.size(st.st_size)}, and this server takes files of {c.size(self.limit)} at most")
                    continue
                with open(path, "rb") as f:
                    data = f.read(self.limit + 1)
                w.window.set_status(f"Sending {os.path.basename(path)}...")
                ids.append(self.account.upload(w.channel, os.path.basename(path), data))
            except OSError as e:
                refused.append(f"{path}: {c.show(e.strerror or e)}")
            except c.ChatError as e:
                refused.append(f"{path}: {e}")
        if ids:
            try:
                post = self.account.send(w.channel, w.remember(), w.root, ids)
            except c.ChatError as e:
                return self.failed(e)
            w.typed = ""
            w.toolbar()
            self.take_post(post, mine=True)
            self.render_all()
        w.status()
        if refused:
            self.say("Not sent:\n" + "\n".join(refused))

    def post_menu(self, w, p):
        mine = bool(self.account) and p.user == self.account.me.id
        self.tb.entry("post-menu", "reply", greyed=bool(p.kind.startswith("system_")))
        self.tb.entry("post-menu", "edit", greyed=not mine)
        self.tb.entry("post-menu", "delete", greyed=not mine)
        self.show_menu("post-menu", w, p)

    def post_chosen(self, w, p, entry, value):
        if entry == "reply":
            self.open_thread(w.channel, p.root or p.id)
        elif entry == "copy":
            wimp.set_clipboard(p.text)
        elif entry == "edit":
            box = wimp.create_box("Edit - Chat", "Change the post (Return or Save sends it):", p.text, ["Cancel", "Save"])
            self.boxes[box.id()] = lambda index, text: self.edit(p, text) if index == 1 and text.strip() and text != p.text else None
        elif entry == "delete":
            self.confirm("Delete this post? It goes for everyone.", "Delete", lambda: self.delete(p))

    def edit(self, p, text):
        try:
            got = self.account.edit(p.id, text)
        except c.ChatError as e:
            return self.failed(e)
        if got:
            self.take_post(got, mine=True, replace=True)
            self.render_all()

    def delete(self, p):
        try:
            self.account.delete(p.id)
        except c.ChatError as e:
            return self.failed(e)
        self.drop_post(p.channel, p.id)
        self.render_all()

    def toggle_reaction(self, p, name):
        if not self.account:
            return
        try:
            if self.account.me.id in p.reactions.get(name, []):
                self.account.unreact(p.id, name)
            else:
                self.account.react(p.id, name)
        except c.ChatError as e:
            self.failed(e)

    def react_chosen(self, entry, value):
        win, p = self.menu_for
        if not isinstance(p, c.Post):
            return
        name = value.strip().strip(":").lower() if entry == "other" else entry
        if not c.EMOJI_NAME.fullmatch(name or ""):
            return self.say("Type an emoji's short name, such as thumbsup or tada.")
        if self.account and self.account.me.id not in p.reactions.get(name, []):
            try:
                self.account.react(p.id, name)
            except c.ChatError as e:
                self.failed(e)

    # -- Files and pictures --

    def picture(self, f):
        """A picture file's thumbnail as a data: URL (fetched once), or None."""
        if f.id not in self.thumbs:
            try:
                self.thumbs[f.id] = c.picture_url(self.account.thumbnail(f.id))
            except c.ChatError:
                self.thumbs[f.id] = None
        return self.thumbs[f.id]

    def save_file(self, f):
        self.tb.set("save-file", "file", c.safe_name(f.name))
        box = self.tb.show("save-file")
        self.saves[box.id()] = f

    def saved(self, target, path):
        f = self.saves.pop(target, None)
        if f is None or not self.account:
            return
        try:
            self.busy(f"Fetching {f.name}...")
            data = self.account.file_bytes(f.id)
            with open(path, "wb") as out:
                out.write(data)
        except c.ChatError as e:
            return self.failed(e)
        except OSError as e:
            return self.say(f"Could not save {path}: {e.strerror or e}.")
        self.busy("")

    # -- The server's events --

    def drain(self):
        if not self.events:
            return
        for item in self.events.take():
            if item[0] == "open":
                self.connected, self.connection = True, self.route.note
                if self.lost:
                    self.lost = False
                    self.catch_up()
                self.dirty_main = True
            elif item[0] == "lost":
                self.connected, self.lost = False, True
                self.connection = f"The connection to the server was lost ({c.one_line(item[1], 80)}): trying again in {item[2]:.0f} s."
                self.dirty_main = True
                for w in self.views():
                    w.status()
            elif item[0] == "text" and self.account:
                self.apply(self.account.event(item[1]))
        self.render_all()

    def catch_up(self):
        """After the connection came back: what changed meanwhile."""
        try:
            self.load_channels()
            for w in self.views():
                self.reload_view(w, show=False)
                self.dirty.add(w.channel)
        except c.ChatError as e:
            self.failed(e)

    def apply(self, ev):
        a = self.account
        if ev.kind == "reply" and not ev.ok and ev.seq <= 1:
            return self.signed_out("The server no longer takes this sign-in.")
        if ev.kind in ("post", "edited"):
            self.take_post(ev.post, mentions=ev.mentions, replace=ev.kind == "edited", event=True)
        elif ev.kind == "deleted":
            self.drop_post(ev.channel, ev.post.id)
        elif ev.kind in ("reaction", "unreaction"):
            for p in self.find_posts(ev.channel, ev.post_id):
                users = p.reactions.setdefault(ev.emoji, [])
                if ev.kind == "reaction" and ev.user not in users:
                    users.append(ev.user)
                elif ev.kind == "unreaction" and ev.user in users:
                    users.remove(ev.user)
                if not users:
                    p.reactions.pop(ev.emoji, None)
                self.dirty.add(ev.channel)
        elif ev.kind == "typing" and ev.channel in self.channels and ev.user and ev.user != a.me.id:
            try:
                a.need_users([ev.user])
            except c.ChatError:
                pass
            self.channels[ev.channel].typing[ev.user] = (time.monotonic() + TYPING_SECONDS, ev.root)
            for w in self.views(ev.channel):
                w.status()
        elif ev.kind == "viewed":
            for cid in getattr(ev, "channels", None) or [ev.channel]:
                ch = self.channels.get(cid)
                if ch and (ch.unread or ch.mentions):
                    ch.unread = ch.mentions = 0
                    self.dirty_main = True
        elif ev.kind == "channel":
            try:
                self.load_channels()
            except c.ChatError as e:
                return self.failed(e)
            self.dirty_main = True

    def find_posts(self, cid, pid):
        found = []
        ch = self.channels.get(cid)
        if ch and pid in ch.posts:
            found.append(ch.posts[pid])
        for w in self.views(cid):
            if pid in w.thread and w.thread[pid] not in found:
                found.append(w.thread[pid])
        return found

    def take_post(self, post, mentions=(), replace=False, event=False, mine=False):
        """A post written (here, or arriving): put in its channel and its thread's windows, counted, and told of."""
        a = self.account
        try:
            a.need_users([post.user])
        except c.ChatError:
            pass
        ch = self.channels.get(post.channel)
        if ch is None:
            # (A conversation new to this list: a direct message from someone new, say.)
            try:
                self.load_channels()
            except c.ChatError:
                pass
            ch = self.channels.get(post.channel)
            self.dirty_main = True
            if ch is None:
                return
        new = post.id not in ch.posts
        if ch.loaded or not new:
            old = ch.posts.get(post.id)
            if old is not None:
                post.replies = max(post.replies, old.replies)
            ch.add(post)
        if post.root and new and not replace:
            root = ch.posts.get(post.root)
            if root is not None:
                root.replies += 1
        for w in self.views(post.channel):
            if w.root and (post.id == w.root or post.root == w.root):
                if post.id not in w.thread:
                    w.order.append(post.id)
                w.thread[post.id] = post
        self.dirty.add(post.channel)
        ch.typing.pop(post.user, None)
        if not event or replace or post.user == a.me.id or mine:
            return
        # Someone else's new post.
        shown = [w for w in self.views(post.channel) if w.id == self.focus]
        if shown:
            try:
                a.mark_read(ch.id)
            except c.ChatError:
                pass
            return
        ch.unread += 1
        for_me = a.me.id in mentions or ch.kind in ("direct", "group")
        if a.me.id in mentions:
            ch.mentions += 1
        self.dirty_main = True
        if for_me:
            where = "" if ch.kind == "direct" else f" in {ch.name}"
            try:
                wimp.notify(f"{a.user(post.user).shown()}{where}", c.plain(post.text, 200) or "(a file)", 1)
            except (ossys.Error, ossys.CallError):
                pass

    def drop_post(self, cid, pid):
        ch = self.channels.get(cid)
        if ch:
            gone = ch.posts.get(pid)
            ch.remove(pid)
            if gone and gone.root and gone.root in ch.posts:
                ch.posts[gone.root].replies = max(0, ch.posts[gone.root].replies - 1)
        for w in self.views(cid):
            if pid in w.thread:
                del w.thread[pid]
                w.order.remove(pid)
            if w.root == pid:
                w.close()
        self.dirty.add(cid)

    def render_all(self):
        for cid in list(self.dirty):
            for w in self.views(cid):
                w.render()
        self.dirty.clear()
        if self.dirty_main and self.main:
            self.main.render()
        self.dirty_main = False

    def expire_typing(self):
        """The next moment a typing notice runs out (ms from now), or -1; notices run out are taken away."""
        now, soonest = time.monotonic(), None
        for ch in self.channels.values():
            gone = [uid for uid, (until, _) in ch.typing.items() if until <= now]
            for uid in gone:
                del ch.typing[uid]
            if gone:
                for w in self.views(ch.id):
                    w.status()
            for until, _ in ch.typing.values():
                soonest = until if soonest is None else min(soonest, until)
        return -1 if soonest is None else max(10, int((soonest - now) * 1000) + 10)

    # -- Desktop events --

    def leave(self):
        if self.events:
            self.events.stop()
        if self.account:
            self.account.sign_out()
        raise SystemExit(0)

    def named(self, e):
        win, row = self.menu_for
        actions = {"main": self.show_main, "sign-in": self.sign_in, "sign-out": self.sign_out, "help": self.help, "quit.quit": self.leave}
        if e.name in actions:
            actions[e.name]()
        elif e.name == "save-file":
            self.saved(e.wimp["target"], e.value)
        elif e.object == "post-menu" and isinstance(win, ChannelView) and win.id in self.windows and isinstance(row, c.Post):
            self.post_chosen(win, row, e.component, e.value)
        elif e.object == "react-menu":
            self.react_chosen(e.component, e.value)
        elif e.object == "view-menu" and isinstance(win, ChannelView) and win.id in self.windows:
            win.chosen(e.component)
        elif e.name == "direct-with" and isinstance(row, list):
            n = e.component.rpartition("/")[2]
            if n.isdigit() and int(n) < len(row):
                self.direct_with(row[int(n)])

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        win = self.windows.get(target)
        e = self.tb.event(event)
        if e is None:
            return
        if e.name:
            return self.named(e)
        if kind == "file-offered":
            if event["text"] != WAKE:
                self.show_main()
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "window-menu" and win:
            win.menu(event["text"])
        elif kind == "form-button" and win:
            win.button(event["text"])
        elif kind == "form-changed" and win:
            win.changed(event["text"])
        elif kind == "item-drop" and win:
            win.drop([p for p in event["text"].split("\n") if p.startswith("/")])
        elif kind == "key-press" and win:
            win.key(event["text"])
        elif kind == "window-focus" and win:
            self.focus = target
            win.focused()
        elif kind == "close-request" and win:
            win.close_request()
        elif kind == "box-choice" and target in self.boxes:
            answer = self.boxes.pop(target)
            if answer:
                answer(event["index"], event["text"])
        elif kind == "window-closed":
            if win:
                win.closed()
            if self.focus == target:
                self.focus = None
            self.boxes.pop(target, None)

    def main_loop(self):
        while True:
            event = wimp.poll(self.expire_typing())
            if event["kind"] != "none":
                try:
                    self.handle(event)
                except c.ChatError as e:
                    self.failed(e)
            try:
                self.drain()
            except c.ChatError as e:
                self.failed(e)


class SignInForm(Window):
    def button(self, name):
        a = self.app
        if name == "cancel":
            self.close()
        elif name == "help":
            a.help()
        elif name == "go":
            if a.finish_sign_in(self.values()):
                self.close()

    def closed(self):
        super().closed()
        self.app.form = None


def main():
    # If Chat is already running, it shows its window and this one has nothing to do.
    if wimp.offer_file("/", CLAIM):
        return
    app = Chat()
    app.show_main()
    app.main_loop()


if __name__ == "__main__":
    main()
