#!/bin/python
r"""!Mail: Microsoft 365 and Outlook.com mail and calendars, through Microsoft Graph.

Graph is HTTPS that allows cross-origin requests, so Mail works through the browser alone, with no
ossys-netd helper (IMAP and SMTP, which Claws Mail, Alpine and NeoMutt use, need the helper).

Mail sits on the icon bar while it runs. A click on its icon opens the mailbox: the folders along
the top (a folder with folders below it has [+n], which shows them on a line of their own), and the
messages of the one chosen (sender, subject, date; unread ones in bold), a page at a time (Older,
Newer). Search finds messages in the folder or in all mail. A click on a message opens it in a
window of its own: Reply, Reply to all, Forward, Delete, Mark unread, Move to..., and Show pictures.
Its attachments are listed: a click opens one as a double-click on a file of its type would; the
menu button on one saves it (a save box, whose icon is dragged to a directory). A draft opens to be
written on. New message, and each reply, is a text window with To, Cc and Subject above it, Send,
Save draft (also Ctrl-S) and Attach...; files dropped on it are attached. Closing one not sent offers to save it
as a draft (on the server, in Drafts).

Several accounts may be signed in at once (Add account); the mailbox shows one, chosen above it,
and a new message chooses which it is from. The calendar (Calendar... on the icon's menu, or the
application !Calendar, which hands over to this program) shows a day, week or month of an account's
calendar; an event opens in a window with Accept, Maybe and Decline for an invitation, Edit... and
Delete; New event and Edit... give a form. Times are shown in the local time zone (TZ).

Signing in is OAuth 2.0's authorization code flow with PKCE, for an application the site
registers in Microsoft Entra as a single-page application (Configure > Mail holds its ID). The
sign-in page opens in a tab of the host browser; it sends the browser back to OSSys's own
/oauth/callback.html, which hands the answer to the Net module, from which Mail takes it by the
state it chose. The tokens are kept in this program's memory only: quitting signs out.

Everything from the server goes into a document only escaped (maillib.esc) or cut down
(maillib.clean_html), and a link's target is a number into a table kept here (Document.href),
never text from a message. Pictures from elsewhere are not fetched unless Show pictures is chosen.

The icon, the menus, Info, the save box for an attachment, the boxes that ask (Quit, and
Discard/Cancel/Save draft for a message not sent) and the event form are objects of its Res file
(the Toolbox). Move to... (the folder tree) and a message's Attachments (each with
Remove) are Menus of it whose entries are set as it runs, a tree of entries named by numbers into
a table kept here. A message being written is marked modified (its title starts with "* ") while
what is in it differs from what was last saved, so closing it, Quit and the end of the session ask.
The document and text windows are its own.
"""

import base64
import mimetypes
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import maillib as m  # noqa: E402
import ossys  # noqa: E402
from ossys import net, toolbox, wimp  # noqa: E402

esc = m.esc
# Its objects (the Toolbox): the icon, the menus, Info, the save box, the boxes that ask, the event form.
RES = os.path.join(APP, "Res")
# Links in a document are whole numbers made whole against this: what comes back is "/mailapp/12", and 12 is a place in a table.
BASE = "/mailapp/doc"
CLAIM = "mail-app"
# (What !Calendar offers the running Mail, as a file of the type above: show the calendar.)
CALENDAR = "calendar:"
CONFIGURE = "/apps/!Configure/!RunImage.py"
SECTION = os.path.join(APP, "MailSection.json")
SIGN_IN_MINUTES = 10
# (A message being written is compared with what was saved this long after typing in it pauses, as Edit does.)
CHECK_AFTER = 0.15
DAY = 86400
VIEWS = ("Day", "Week", "Month")
_started = []


def start(argv, cwd="/home"):
    """Starts a program on its own (its own session, nothing of ours as its input or output)."""
    for p in _started[:]:
        if p.poll() is not None:
            _started.remove(p)
    _started.append(subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))


def midnight(seconds, days=0):
    """Local midnight of the day `seconds` falls on, `days` later (mktime puts days past a month's end right)."""
    t = time.localtime(seconds)
    return time.mktime((t[0], t[1], t[2] + days, 0, 0, 0, 0, 0, -1))


class Account:
    """One signed-in account: its tokens (in memory only), and what the mailbox shows of it."""

    def __init__(self, tokens, graph, user, write=True, calendar=True):
        # (write: False for an account signed in to read mail only, which may change nothing; calendar: False for
        # that one, and for one signed in for mail alone.)
        self.tokens, self.graph, self.user, self.write, self.calendar = tokens, graph, user, write, calendar
        self.top, self.below, self.parent, self.by_id, self.known = [], {}, {}, {}, {}
        self.folder, self.open = "", []
        self.pages, self.page_at, self.next_page, self.messages = [], 0, "", []
        self.search, self.search_all = "", False

    def signed_in(self):
        return f"Signed in as {self.user}" + ("." if self.calendar else ", for mail only." if self.write else ", to read mail only.")

    def folder_is(self, well_known, fid=None):
        if well_known not in self.known:
            try:
                self.known[well_known] = self.graph.folder_id(well_known)
            except m.MailError:
                self.known[well_known] = ""
        fid = self.folder if fid is None else fid
        return bool(fid) and self.known.get(well_known) == fid

    def load_folders(self):
        self.top, self.below = self.graph.folders()
        self.by_id = {f["id"]: f for f in self.top}
        self.parent = {}
        for pid, children in self.below.items():
            for c in children:
                self.by_id[c["id"]] = c
                self.parent[c["id"]] = pid
        self.folder_is("inbox")
        self.top.sort(key=lambda f: (f["id"] != self.known.get("inbox"), f.get("displayName", "").lower()))

    def chain(self, fid):
        """The folders above `fid`, the top first."""
        up = []
        while fid in self.parent and len(up) < m.FOLDER_DEPTH + 1:
            fid = self.parent[fid]
            up.insert(0, fid)
        return up

    def name(self, fid):
        return m.show((self.by_id.get(fid) or {}).get("displayName", ""))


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
    def close_request(self): self.close()

    def closed(self):
        self.app.windows.pop(self.id, None)

    def close(self):
        self.closed()
        self.window.close()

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
        return self.links.get(int(n)) if head == "/mailapp" and n.isdigit() else None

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
        """A link from a message: opened in a tab of the host browser (an address), or a new message (mailto:)."""
        low = url.lower()
        if low.startswith("mailto:"):
            to = url[7:].split("?")[0]
            return self.href(label, lambda: self.app.compose(to=urllib.parse.unquote(to)))
        if low.startswith("http://") or low.startswith("https://"):
            return self.href(label, lambda: self.app.open_web(url))
        return label

    def account_controls(self, chosen):
        """The account chooser, where more than one is signed in."""
        a = self.app
        if len(a.accounts) < 2:
            return []
        return [{"kind": "choice", "name": "account", "label": "Account", "value": chosen.user if chosen else "",
                 "options": [x.user for x in a.accounts]}]

    def signed_out_html(self, what):
        a = self.app
        if not a.client_id():
            return a.explain_html(self)
        if a.pending:
            return ("<h2>Mail</h2><p>Waiting for you to sign in, in the browser tab that has opened. When you have, this window fills itself.</p>"
                    f"<p>{self.href('Cancel signing in', a.cancel_sign_in)}</p>")
        return (f"<h2>{what}</h2><p>Mail reads your Microsoft 365 or Outlook.com mail and calendar. <b>Sign in</b> opens Microsoft's sign-in page "
                "in a tab of this browser; when you have signed in there, the tab closes and your mail appears here.</p>"
                f"<p>{self.href('Sign in', a.sign_in)} &nbsp; {self.href('Configure...', a.configure)}</p>")


class Mailbox(Document):
    """The main window: the folders, and a page of the chosen folder's messages (or of what a search found)."""

    def __init__(self, app):
        super().__init__(app, "Mail")
        self.window.set_help("Mail: the folders along the top, the messages of the one chosen below. Click a message to read it.")

    def toolbar(self):
        a = self.app
        acct = a.current
        off = "" if acct else "disabled"
        controls = [{"kind": "button", "name": "signin", "label": "Add account" if acct else "Sign in", "value": "disabled" if a.pending else ""}]
        if acct:
            controls.append({"kind": "button", "name": "signout", "label": "Sign out"})
        controls += self.account_controls(acct)
        controls += [{"kind": "button", "name": "refresh", "label": "Refresh", "value": off},
                     {"kind": "button", "name": "new", "label": "New message", "value": off if acct and acct.write else "disabled"},
                     {"kind": "button", "name": "newer", "label": "Newer", "value": off if acct and acct.page_at > 0 else "disabled"},
                     {"kind": "button", "name": "older", "label": "Older", "value": off if acct and acct.next_page else "disabled"}]
        if acct:
            controls += [{"kind": "field", "name": "find", "label": "Search", "value": acct.search},
                         {"kind": "choice", "name": "where", "label": "", "value": "All mail" if acct.search_all else "This folder",
                          "options": ["This folder", "All mail"]},
                         {"kind": "button", "name": "search", "label": "Find"}]
            if acct.search:
                controls.append({"kind": "button", "name": "clear", "label": "Clear search"})
        wimp.set_toolbar(self.window, controls)

    def folder_link(self, acct, f):
        name = esc(f.get("displayName", ""))
        unread = f.get("unreadItemCount") or 0
        label = (f"<b>{name}</b>" if f["id"] == acct.folder and not acct.search else name) + (f" ({unread})" if unread else "")
        out = self.href(label, lambda: self.app.open_folder(acct, f["id"]), lambda: self.app.folder_menu(acct, f))
        if acct.below.get(f["id"]):
            sign = "-" if f["id"] in acct.open else "+"
            out += " " + self.href(f"[{sign}{len(acct.below[f['id']])}]", lambda: self.app.expand(acct, f["id"]))
        return out

    def render(self):
        self.links = {}
        a = self.app
        acct = a.current
        parts = []
        if not acct:
            parts.append(self.signed_out_html("Mail"))
        else:
            parts.append("<p>" + " &nbsp;| &nbsp;".join(self.folder_link(acct, f) for f in acct.top) + "</p>")
            # A line for each folder shown open, its folders below it.
            for fid in acct.open:
                children = acct.below.get(fid) or []
                if children:
                    parts.append(f"<p>{esc(acct.name(fid))} &gt; " + " &nbsp;| &nbsp;".join(self.folder_link(acct, c) for c in children) + "</p>")
            if acct.search:
                where = "all mail" if acct.search_all else acct.name(acct.folder)
                parts.append(f"<p><i>Messages found for “{esc(acct.search)}” in {esc(where)}.</i></p>")
            if not acct.messages:
                parts.append("<p>Nothing was found.</p>" if acct.search else "<p>There are no messages here.</p>")
            else:
                sent = not acct.search and (acct.folder_is("sentitems") or acct.folder_is("drafts"))
                rows = []
                for msg in acct.messages:
                    person = m.everyone(msg.get("toRecipients")) if sent else m.who(msg.get("from"))
                    subject = esc(msg.get("subject") or "(no subject)")
                    if not msg.get("isRead") and not msg.get("isDraft"):
                        subject = f"<b>{subject}</b>"
                    if msg.get("isDraft"):
                        subject = "<i>[Draft]</i> " + subject
                    clip = " [+]" if msg.get("hasAttachments") else ""
                    rows.append(f"<tr><td>{esc(person)}</td>"
                                f"<td>{self.href(subject, lambda msg=msg: a.read(acct, msg), lambda msg=msg: a.message_menu(acct, msg))}{clip}</td>"
                                f"<td>{esc(m.when(msg.get('receivedDateTime', '')))}</td></tr>")
                parts.append(f"<table><tr><th>{'To' if sent else 'From'}</th><th>Subject</th><th>Date</th></tr>" + "".join(rows) + "</table>")
        self.window.set_document("".join(parts), BASE, "")
        self.toolbar()
        self.window.set_status(a.note)

    def button(self, name):
        a = self.app
        acct = a.current
        actions = {"signin": a.sign_in, "signout": a.sign_out, "refresh": a.refresh, "new": a.compose,
                   "newer": lambda: a.turn(acct, -1), "older": lambda: a.turn(acct, 1), "clear": lambda: a.open_folder(acct, acct.folder)}
        if name in ("find", "search") and acct:
            v = self.values()
            a.search(acct, v.get("find", ""), v.get("where") == "All mail")
        elif name in actions:
            actions[name]()

    def changed(self, name):
        if name == "account":
            self.app.choose_account(self.values().get("account", ""))

    def key(self, key):
        if key == "F5":
            self.app.refresh()

    def drop(self, paths):
        self.app.compose(files=paths)

    def popup(self):
        self.app.icon_menu(self)

    def closed(self):
        super().closed()
        self.app.main = None


class Reader(Document):
    """One message."""

    def __init__(self, app, acct, summary):
        super().__init__(app, m.show(summary.get("subject") or "(no subject)")[:80] + " - Mail")
        self.window.set_help("A message. The menu button on an attachment saves it; a click opens it.")
        self.acct = acct
        self.mid, self.msg, self.attachments, self.pictures, self.blocked = summary["id"], None, [], False, 0
        self.inline = {}

    def load(self):
        g = self.acct.graph
        self.msg = g.message(self.mid)
        self.attachments = g.attachments(self.mid) if self.msg.get("hasAttachments") else []
        body = self.msg.get("body") or {}
        # Pictures inside the message itself (cid:): fetched with it, small ones only.
        self.inline = {}
        if (body.get("contentType") or "").lower() == "html" and "cid:" in (body.get("content") or ""):
            room = m.PICTURES_MOST
            for att in self.attachments:
                if att.get("isInline") and att.get("size", 0) <= min(room, m.PICTURE_MOST):
                    whole = g.attachment(self.mid, att["id"])
                    try:
                        data = base64.b64decode(whole.get("contentBytes") or "")
                    except ValueError:
                        continue
                    url = m.picture_url(whole.get("contentType"), data)
                    if url and whole.get("contentId"):
                        self.inline[whole["contentId"].strip("<>")] = url
                        room -= len(url)

    def render(self):
        self.links = {}
        msg = self.msg
        rows = [("From", m.who(msg.get("from"), True)), ("To", m.everyone(msg.get("toRecipients"))),
                ("Cc", m.everyone(msg.get("ccRecipients"))), ("Date", m.when(msg.get("receivedDateTime", ""), True))]
        if len(self.app.accounts) > 1:
            rows.append(("Account", self.acct.user))
        head = "".join(f"<tr><th>{k}</th><td>{esc(v)}</td></tr>" for k, v in rows if v)
        parts = [f"<h3>{esc(msg.get('subject') or '(no subject)')}</h3>", f"<table>{head}</table>"]
        # (Pictures inside the message are shown in it, not listed.)
        files = [att for att in self.attachments if not att.get("isInline")]
        if files:
            items = [f"<li>{self.href(esc(att.get('name') or 'attachment'), lambda att=att: self.app.open_attachment(self, att), lambda att=att: self.attachment_menu(att))}"
                     f" <small>({esc(m.size(att.get('size')))})</small></li>" for att in files]
            parts.append("<p>Attachments (click to open; the menu button to save):</p><ul>" + "".join(items) + "</ul>")
        parts.append("<hr>")
        body = msg.get("body") or {}
        content = body.get("content") or ""
        self.blocked = 0
        if (body.get("contentType") or "").lower() == "html":
            parts.append(m.clean_html(content, self.web_link, self.picture))
        else:
            parts.append(m.plain_body(content, self.web_link))
        self.window.set_document("".join(parts), BASE, "")
        self.toolbar()
        self.window.set_status(f"{self.blocked} picture{'s' if self.blocked != 1 else ''} from elsewhere not shown: Show pictures fetches "
                               f"{'them' if self.blocked != 1 else 'it'} (and tells the sender you read this)." if self.blocked else "")

    def picture(self, src):
        """What a picture's source shows: its own pictures (cid:) and data: ones, and others only with Show pictures."""
        low = src.lower()
        if low.startswith("cid:"):
            return self.inline.get(src[4:].strip("<>"))
        if low.startswith("data:"):
            return src if m.DATA_PICTURE.match(src) and len(src) <= m.PICTURE_MOST else None
        if low.startswith("http://") or low.startswith("https://"):
            if not self.pictures:
                self.blocked += 1
                return None
            return self.app.remote_picture(src)
        return None

    def toolbar(self):
        unread = not (self.msg or {}).get("isRead", True)
        pictures = {"kind": "button", "name": "pictures", "label": "Hide pictures" if self.pictures else "Show pictures"}
        if not self.acct.write:
            return wimp.set_toolbar(self.window, [pictures])
        wimp.set_toolbar(self.window, [
            {"kind": "button", "name": "reply", "label": "Reply"}, {"kind": "button", "name": "replyAll", "label": "Reply to all"},
            {"kind": "button", "name": "forward", "label": "Forward"}, {"kind": "button", "name": "delete", "label": "Delete"},
            {"kind": "button", "name": "unread", "label": "Mark read" if unread else "Mark unread"},
            {"kind": "button", "name": "move", "label": "Move to..."}, pictures])

    def button(self, name):
        a = self.app
        if name in ("reply", "replyAll", "forward"):
            a.respond(self, name)
        elif name == "delete":
            a.delete(self.acct, self.msg)
        elif name == "unread":
            a.mark(self.acct, self.msg, not self.msg.get("isRead", True))
            self.toolbar()
        elif name == "move":
            a.move_menu(self.acct, self.msg, self)
        elif name == "pictures":
            self.pictures = not self.pictures
            a.busy("Fetching pictures..." if self.pictures else "")
            self.render()
            a.busy("")

    def attachment_menu(self, att):
        self.app.tb.entry("attachment-menu", "file", text=f"File '{m.show(att.get('name'))[:30]}'")
        self.app.show_menu("attachment-menu", self, att)

    def popup(self):
        for name in ("reply", "replyAll", "forward", "delete", "move"):
            self.app.tb.entry("message-menu", name, greyed=not self.acct.write)
        self.app.tb.entry("message-menu", "pictures", ticked=self.pictures)
        self.app.show_menu("message-menu", self)

    def chosen(self, entry, row):
        """An entry of the Res file's message-menu or attachment-file, chosen for this message (and attachment)."""
        if entry in ("reply", "replyAll", "forward", "delete", "pictures"):
            self.button(entry)
        elif entry == "move":
            self.app.move_menu(self.acct, self.msg, self)
        elif entry == "open" and row:
            self.app.open_attachment(self, row)
        elif entry == "save" and row:
            self.app.save_attachment(self, row)


class Composer(Window):
    """A message being written: a text window, with From (with several accounts), To, Cc and Subject above
    it, Send, Save draft and Attach.... Kept on the server as a draft once saved (`draft`, its id), and its
    attachments then are the draft's (`held`); files attached since (`files`) go up when it is saved or sent."""

    def __init__(self, app, acct, to="", cc="", subject="", text="", how="new", mid="", draft="", held=None, note=""):
        title = {"new": "New message", "reply": "Reply", "replyAll": "Reply to all", "forward": "Forward"}[how]
        super().__init__(app, wimp.create_text(f"{'Draft' if draft else title} - Mail"))
        # (Titled through the Toolbox, which puts "* " in front while it is modified.)
        app.tb.set_title(self.window, f"{'Draft' if draft else title} - Mail")
        self.acct, self.how, self.mid, self.draft = acct, how, mid, draft
        self.held, self.files, self.removed, self.quoted, self.note = list(held or []), [], [], None, note
        self.window.set_help("A message to send: To and Cc take addresses separated by commas. Files dropped here are attached.")
        self.fields = {"to": to, "cc": cc, "subject": subject}
        self.toolbar()
        self.window.set_text(text)
        self.saved = self.state()
        self.status()

    def toolbar(self):
        controls = []
        if len(self.app.accounts) > 1 and self.how == "new" and not self.draft:
            controls.append({"kind": "choice", "name": "from", "label": "From", "value": self.acct.user, "options": [x.user for x in self.app.accounts]})
        controls += [{"kind": "field", "name": k, "label": label, "value": self.fields[k]} for k, label in (("to", "To"), ("cc", "Cc"), ("subject", "Subject"))]
        controls += [{"kind": "button", "name": "send", "label": "Send"}, {"kind": "button", "name": "draft", "label": "Save draft"},
                     {"kind": "button", "name": "attach", "label": "Attach..."}]
        if self.held or self.files:
            controls.append({"kind": "button", "name": "attached", "label": f"Attachments ({len(self.held) + len(self.files)})..."})
        wimp.set_toolbar(self.window, controls)

    def remember(self):
        """Keeps what is typed in the fields (the toolbar is made afresh when attachments change)."""
        v = self.values()
        self.fields = {k: v.get(k, self.fields[k]) for k in self.fields}
        return v

    def state(self):
        v = self.values()
        return (v.get("to", ""), v.get("cc", ""), v.get("subject", ""), self.window.get_text(), len(self.files), len(self.removed))

    def unsaved(self):
        now = self.state()
        return now != self.saved and (any(now[:4]) or now[4] or now[5] or self.draft)

    def check(self):
        """Tells the Toolbox whether what is written differs from what was last saved (reading the text,
        which has the Wimp tell of the next change to it)."""
        self.app.checking.pop(self.id, None)
        self.app.tb.set_modified(self.window, bool(self.unsaved()))
        self.app.modified_changed()

    def text_changed(self):
        # (The first change is shown at once; the next are compared after a pause in typing.)
        if self.id not in self.app.tb.modified:
            self.check()
        else:
            self.app.checking.setdefault(self.id, time.monotonic() + CHECK_AFTER)

    def status(self, doing=""):
        names = [f"{m.show(a.get('name'))} ({m.size(a.get('size'))})" for a in self.held] + [f"{n} ({m.size(s)})" for _, n, s in self.files]
        line = doing or ("Attached: " + ", ".join(names) + "." if names else "")
        extra = self.note or ("Replies and forwards carry the message they answer below what is written here." if self.how != "new" else "")
        self.window.set_status(" ".join(x for x in (line, extra) if x))

    def key(self, key):
        if key == "Ctrl+s":
            self.app.save_draft(self)

    def button(self, name):
        if name == "send":
            self.app.send(self)
        elif name == "draft":
            self.app.save_draft(self)
        elif name == "attach":
            self.app.attach_box(self)
        elif name == "attached":
            self.attached_menu()

    def changed(self, name):
        if name == "from":
            chosen = next((x for x in self.app.accounts if x.user == self.values().get("from")), None)
            if chosen:
                self.acct = chosen
        self.check()

    def drop(self, paths):
        self.app.add_files(self, paths)

    def attached_menu(self):
        """The Res file's attached-menu: an entry for each file, named by its place in `what`, holding Remove."""
        what = self.held + self.files
        labels = [f"{m.show(a.get('name'))[:40]} ({m.size(a.get('size'))})" for a in self.held] + [f"{f[1][:40]} ({m.size(f[2])})" for f in self.files]
        self.app.tb.set_entries("attached-menu", [{"name": str(n), "text": label, "entries": [{"name": "remove", "text": "Remove", "event": "remove-attachment"}]}
                                                  for n, label in enumerate(labels)])
        self.app.show_menu("attached-menu", self, what)

    def remove(self, what):
        self.remember()
        if what in self.files:
            self.files.remove(what)
        elif what in self.held:
            self.held.remove(what)
            self.removed.append(what["id"])
        self.toolbar()
        self.status()
        self.check()

    # (Closing it while it is modified is the Toolbox's: the Res file's DCS, Discard, Cancel or Save draft, answered
    # as dcs.discard, .cancel or .save. A close request that reaches here is for a message with nothing unsaved.)

    def close(self):
        self.app.checking.pop(self.id, None)
        self.app.tb.set_modified(self.window, False)
        super().close()
        self.app.modified_changed()

    def answered(self, action):
        if action == "discard" or (action == "save" and self.app.save_draft(self)):
            self.close()


class Calendar(Document):
    """A day, a week (from Monday) or a month of an account's calendar."""

    def __init__(self, app):
        super().__init__(app, "Calendar")
        self.window.set_help("Calendar: click an event to see it. Previous and Next move by the view's length.")
        self.view, self.at, self.events, self.acct, self.span = "Week", time.time(), [], None, (0, 0)

    def range(self):
        if self.view == "Day":
            first = midnight(self.at)
            return first, midnight(first, 1)
        if self.view == "Week":
            first = midnight(self.at, -time.localtime(self.at).tm_wday)
            return first, midnight(first, 7)
        t = time.localtime(self.at)
        first = time.mktime((t[0], t[1], 1, 0, 0, 0, 0, 0, -1))
        return first, time.mktime((t[0], t[1] + 1, 1, 0, 0, 0, 0, 0, -1))

    def load(self):
        a = self.app
        if self.acct not in a.accounts:
            self.acct = a.current
        self.events = []
        if not self.acct or not self.acct.calendar:
            return
        first, after = self.range()
        if self.view == "Month":
            first, after = midnight(first, -time.localtime(first).tm_wday), midnight(after, (7 - time.localtime(after).tm_wday) % 7)
        self.span = (first, after)
        a.busy("Fetching the calendar...", self)
        try:
            self.events = self.acct.graph.events(first, after)
        finally:
            a.busy("", self)

    def toolbar(self):
        off = "" if self.acct else "disabled"
        wimp.set_toolbar(self.window, self.account_controls(self.acct) + [
            {"kind": "choice", "name": "view", "label": "", "value": self.view, "options": list(VIEWS)},
            {"kind": "button", "name": "back", "label": "Previous", "value": off}, {"kind": "button", "name": "today", "label": "Today", "value": off},
            {"kind": "button", "name": "on", "label": "Next", "value": off}, {"kind": "button", "name": "new", "label": "New event", "value": off},
            {"kind": "button", "name": "refresh", "label": "Refresh", "value": off}])

    def on_day(self, day):
        """The events on the day starting at local midnight `day`, with their times."""
        after = midnight(day, 1)
        found = []
        for ev in self.events:
            s, e = m.event_span(ev)
            if s is None or e is None or not (s < after and (e > day or (e == s == day))):
                continue
            found.append((s, e, ev))
        return sorted(found, key=lambda x: (not x[2].get("isAllDay"), x[0]))

    def item(self, s, e, ev, day, short=False):
        label = esc(ev.get("subject") or "(no title)")
        response = ((ev.get("responseStatus") or {}).get("response") or "").lower()
        if ev.get("isCancelled"):
            label = f"<s>{label}</s>"
        elif response == "notresponded" and not ev.get("isOrganizer"):
            label = f"<b>{label}</b> ?"
        elif response == "tentativelyaccepted":
            label = f"<i>{label}</i>"
        when = "All day" if ev.get("isAllDay") else ("..." if s < day else time.strftime("%H:%M", time.localtime(s)))
        place = "" if short else m.show((ev.get("location") or {}).get("displayName", ""))
        link = self.href(label, lambda: self.app.open_event(self.acct, ev["id"]))
        return f"{esc(when)} {link}" + (f" <small>({esc(place)})</small>" if place else "")

    def render(self):
        self.links = {}
        a = self.app
        if not self.acct:
            self.window.set_document(self.signed_out_html("Calendar"), BASE, "")
            self.toolbar()
            return
        first, after = self.range()
        today = midnight(time.time())
        if self.view == "Day":
            title = time.strftime("%A %d %B %Y", time.localtime(first))
        elif self.view == "Week":
            title = f"Week of {time.strftime('%d %B %Y', time.localtime(first))}"
        else:
            title = time.strftime("%B %Y", time.localtime(first))
        parts = [f"<h3>{esc(title)}</h3>"]
        if self.view == "Day":
            rows = [f"<tr><td>{self.item(s, e, ev, first)}</td></tr>" for s, e, ev in self.on_day(first)]
            parts.append("<table>" + "".join(rows) + "</table>" if rows else "<p>Nothing on this day.</p>")
        elif self.view == "Week":
            days = [midnight(first, n) for n in range(7)]
            head = "".join(f"<th>{self.day_link(d, time.strftime('%a %d %b', time.localtime(d)), d == today)}</th>" for d in days)
            cells = "".join("<td>" + "<br>".join(self.item(s, e, ev, d, True) for s, e, ev in self.on_day(d)) + "</td>" for d in days)
            parts.append(f"<table><tr>{head}</tr><tr>{cells}</tr></table>")
        else:
            month = time.localtime(first).tm_mon
            rows, d = [], self.span[0]
            names = "".join(f"<th>{n}</th>" for n in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"))
            while d < self.span[1]:
                cells = []
                for n in range(7):
                    day = midnight(d, n)
                    t = time.localtime(day)
                    number = self.day_link(day, str(t.tm_mday), day == today) if t.tm_mon == month else f"<small>{t.tm_mday}</small>"
                    on = self.on_day(day)
                    items = [self.item(s, e, ev, day, True) for s, e, ev in on[:4]] + ([f"<small>and {len(on) - 4} more</small>"] if len(on) > 4 else [])
                    cells.append(f"<td>{number}<br>" + "<br>".join(items) + "</td>")
                rows.append("<tr>" + "".join(cells) + "</tr>")
                d = midnight(d, 7)
            parts.append(f"<table><tr>{names}</tr>" + "".join(rows) + "</table>")
        self.window.set_document("".join(parts), BASE, "")
        self.toolbar()
        zone = time.strftime("%Z") or "local time"
        self.window.set_status(f"{len(self.events)} event{'s' if len(self.events) != 1 else ''}; times in {zone}. "
                               f"{a.note if not a.note.startswith('Signed') else ''}".strip())

    def day_link(self, day, label, today):
        label = esc(label)
        return self.href(f"<u>{label}</u>" if today else label, lambda: self.show("Day", day))

    def show(self, view=None, at=None):
        self.view = view or self.view
        self.at = self.at if at is None else at
        try:
            self.load()
        except m.MailError as e:
            self.app.failed(e)
        self.render()

    def button(self, name):
        if name in ("back", "on"):
            by = -1 if name == "back" else 1
            if self.view == "Month":
                t = time.localtime(self.at)
                self.show(at=time.mktime((t[0], t[1] + by, 1, 12, 0, 0, 0, 0, -1)))
            else:
                self.show(at=midnight(self.at, by * (1 if self.view == "Day" else 7)) + 43200)
        elif name == "today":
            self.show(at=time.time())
        elif name == "new":
            EventForm(self.app, self.acct, None, self.at if self.view == "Day" else None)
        elif name == "refresh":
            self.show()

    def changed(self, name):
        v = self.values()
        if name == "view" and v.get("view") in VIEWS:
            self.show(v["view"])
        elif name == "account":
            chosen = next((x for x in self.app.accounts if x.user == v.get("account")), None)
            if chosen:
                self.acct = chosen
                self.show()

    def key(self, key):
        if key == "F5":
            self.show()

    def popup(self):
        self.app.icon_menu(self)

    def closed(self):
        super().closed()
        self.app.calendar = None


class EventView(Document):
    """One event: when, where, who, the answers, its notes (cleaned as mail is)."""

    def __init__(self, app, acct, eid):
        super().__init__(app, "Event - Calendar")
        self.acct, self.eid, self.ev = acct, eid, None

    def load(self):
        self.ev = self.acct.graph.event(self.eid)

    def render(self):
        self.links = {}
        ev = self.ev
        self.window.set_title(m.show(ev.get("subject") or "(no title)")[:80] + " - Calendar")
        s, e = m.event_span(ev)
        if s is None:
            when = ""
        elif ev.get("isAllDay"):
            last = midnight(e, -1) if e and e > s else s
            when = time.strftime("%a %d %b %Y", time.localtime(s)) + ("" if last == s else " to " + time.strftime("%a %d %b %Y", time.localtime(last))) + ", all day"
        else:
            same = time.localtime(s)[:3] == time.localtime(e)[:3]
            when = time.strftime("%a %d %b %Y %H:%M", time.localtime(s)) + " to " + time.strftime("%H:%M" if same else "%a %d %b %Y %H:%M", time.localtime(e))
        answers = {"accepted": "Accepted", "tentativelyaccepted": "Maybe", "declined": "Declined", "notresponded": "Not answered", "organizer": "Organiser", "none": ""}
        mine = answers.get(((ev.get("responseStatus") or {}).get("response") or "").lower(), "")
        rows = [("When", when), ("Where", m.show((ev.get("location") or {}).get("displayName", ""))),
                ("Organiser", m.who(ev.get("organizer"), True) if ev.get("organizer") else ""), ("Your answer", "" if ev.get("isOrganizer") else mine)]
        people = [f"{m.who(p, True)}" + (f" ({answers.get(((p.get('status') or {}).get('response') or '').lower(), '')})"
                                         if answers.get(((p.get('status') or {}).get('response') or '').lower()) else "") for p in ev.get("attendees") or []]
        if people:
            rows.append(("Invited", ", ".join(people)))
        if len(self.app.accounts) > 1:
            rows.append(("Calendar", self.acct.user))
        head = "".join(f"<tr><th>{k}</th><td>{esc(v)}</td></tr>" for k, v in rows if v)
        parts = [f"<h3>{esc(ev.get('subject') or '(no title)')}{' (cancelled)' if ev.get('isCancelled') else ''}</h3>", f"<table>{head}</table><hr>"]
        body = ev.get("body") or {}
        if (body.get("contentType") or "").lower() == "html":
            # (Pictures: only those inside it, as data:; nothing is fetched from elsewhere for an event.)
            parts.append(m.clean_html(body.get("content") or "", self.web_link,
                                      lambda src: src if m.DATA_PICTURE.match(src) and len(src) <= m.PICTURE_MOST else None))
        else:
            parts.append(m.plain_body(body.get("content") or "", self.web_link))
        self.window.set_document("".join(parts), BASE, "")
        controls = []
        if not ev.get("isOrganizer"):
            controls += [{"kind": "button", "name": "accept", "label": "Accept"}, {"kind": "button", "name": "tentativelyAccept", "label": "Maybe"},
                         {"kind": "button", "name": "decline", "label": "Decline"}]
        controls += [{"kind": "button", "name": "edit", "label": "Edit..."}, {"kind": "button", "name": "delete", "label": "Delete"}]
        wimp.set_toolbar(self.window, controls)

    def button(self, name):
        a = self.app
        if name in ("accept", "tentativelyAccept", "decline"):
            a.answer_event(self, name)
        elif name == "edit":
            EventForm(a, self.acct, self.ev)
        elif name == "delete":
            a.delete_event(self)


class EventForm(Window):
    """A new event, or one being changed: a form."""

    def __init__(self, app, acct, ev=None, day=None):
        self.acct, self.eid = acct, (ev or {}).get("id", "")
        if ev:
            s, e = m.event_span(ev)
            s, e = s or time.time(), e or time.time()
            if ev.get("isAllDay"):
                e = midnight(e, -1) if e > s else s
            body = ev.get("body") or {}
            notes = m.html_text(body.get("content") or "") if (body.get("contentType") or "").lower() == "html" else m.show(body.get("content"))
            was = {"subject": m.show(ev.get("subject")), "allday": "on" if ev.get("isAllDay") else "off",
                   "place": m.show((ev.get("location") or {}).get("displayName", "")),
                   "people": ", ".join(m.show((p.get("emailAddress") or {}).get("address", "")) for p in ev.get("attendees") or []), "notes": notes}
        else:
            # A new event: the next whole hour, for an hour (on the day shown, in the day view).
            now = time.time()
            s = (midnight(day) + 9 * 3600) if day is not None else (now - now % 3600 + 3600)
            e = s + 3600
            was = {"subject": "", "allday": "off", "place": "", "people": "", "notes": ""}
        title = "Change event" if ev else "New event"
        was.update(day=time.strftime("%Y-%m-%d", time.localtime(s)), start=time.strftime("%H:%M", time.localtime(s)),
                   endday=time.strftime("%Y-%m-%d", time.localtime(e)), end=time.strftime("%H:%M", time.localtime(e)))
        # (The Res file's Window "event": its buttons come back as event.cancel.clicked and event.save.clicked.)
        self.template = app.tb.create("event", title=f"{title} - Calendar", values=was)
        super().__init__(app, self.template.window)

    def close(self):
        self.closed()
        self.app.tb.close(self.template)

    def button(self, name):
        if name == "cancel":
            return self.close()
        if name != "save":
            return
        v = self.values()
        try:
            all_day = v.get("allday") == "on"
            s = m.local_moment(v.get("day", ""), "00:00" if all_day else v.get("start", ""))
            e = m.local_moment(v.get("endday", "") or v.get("day", ""), "00:00" if all_day else v.get("end", ""))
            bad = m.addresses(v.get("people", ""))[1]
            if bad:
                raise m.MailError("These are not addresses: " + ", ".join(bad))
            fields = m.event_fields(v.get("subject", "").strip() or "(no title)", s, e, all_day, v.get("place", "").strip(), v.get("people", ""), v.get("notes", ""))
            if self.eid:
                self.acct.graph.update_event(self.eid, fields)
            else:
                self.acct.graph.create_event(fields)
        except m.MailError as err:
            return self.app.failed(err)
        self.close()
        self.app.calendar_changed(self.acct, self.eid)


# ---- The application ----

class Mail:
    def __init__(self):
        self.windows, self.boxes, self.saves, self.main, self.calendar = {}, {}, {}, None, None
        # Messages being written whose text changed, and when to compare it with what was saved.
        self.checking = {}
        self.accounts, self.current, self.pending = [], None, None
        self.note, self.told = "", False
        # The window a menu of the Res file was shown for, and what in it (a message, a folder, an attachment).
        self.menu_for = (None, None)
        # Its objects: the icon (on the right, with the running tasks) is made as the file is loaded.
        self.tb = toolbox.load(RES)
        # (Started again while running, or !Calendar run: the new one hands over to this one, which shows its window.)
        self.claim = wimp.claim_files([CLAIM])

    # -- Settings --

    def option(self, name, otherwise=""):
        return (wimp.get_option(name) or otherwise).strip()

    def client_id(self):
        return self.option("mail.client-id")

    def explain_html(self, doc):
        uri = self.redirect_uri() or "(this OSSys's address)/oauth/callback.html"
        return ("<h2>Mail needs an application ID</h2>"
                "<p>Mail reads and sends Microsoft 365 and Outlook.com mail, and keeps their calendars, through Microsoft Graph, with no relay helper. "
                "Microsoft lets a program sign in only as an application someone has registered. To register one:</p>"
                "<ol><li>In the Microsoft Entra admin centre (entra.microsoft.com), App registrations, New registration. "
                "Supported accounts: your organisation's only, or any organisation's and personal Microsoft accounts.</li>"
                f"<li>Platform: <b>Single-page application</b>, redirect URI <code>{esc(uri)}</code>.</li>"
                "<li>API permissions, Microsoft Graph, delegated: <b>Mail.ReadWrite</b>, <b>Mail.Send</b>, <b>Calendars.ReadWrite</b>, "
                "<b>User.Read</b> and <b>offline_access</b>.</li>"
                "<li>Copy its Application (client) ID into Configure, Mail, with the tenant: <code>common</code> for any account, "
                "or your directory's ID or domain for a registration that takes your organisation's only.</li></ol>"
                f"<p>{doc.href('Configure...', self.configure)}</p>")

    def redirect_uri(self):
        try:
            return net.redirect_uri()
        except OSError:
            return ""

    def configure(self):
        if wimp.offer_file(SECTION, "configure"):
            return
        try:
            start(["/bin/python", CONFIGURE, SECTION])
        except OSError as e:
            self.say(f"Could not start Configure: {m.show(e.strerror or e)}.")

    # -- Small dialogues --

    def say(self, message):
        self.tb.say(m.show(message))

    def confirm(self, message, button, done):
        """Asks before something that cannot be undone, in a box titled as every box of Mail's is."""
        box = wimp.create_box("Message from Mail", message, None, ["Cancel", button])
        self.boxes[box.id()] = lambda index, text: done() if index == 1 else None

    def show_menu(self, name, win, row=None):
        """Shows one of the Res file's menus, for a window (and what in it the menu button was over)."""
        self.menu_for = (win, row)
        self.tb.show_menu(name, win.window.id() if win else None)

    def busy(self, note, where=None):
        w = where or self.main
        if w:
            w.window.set_status(note or ("" if where else self.note))

    def show_main(self):
        if self.main is None:
            self.main = Mailbox(self)
            self.tell_setup()
        else:
            self.main.front()
        self.main.render()

    def tell_setup(self):
        if not self.client_id() and not self.told:
            self.told = True
            box = wimp.create_box("Mail needs setting up", "Mail signs in to Microsoft 365 as an application registered in "
                                  "Microsoft Entra, whose ID goes in Configure > Mail. The Mail window says what to register.",
                                  None, ["OK", "Configure..."])
            self.boxes[box.id()] = lambda index, text: self.configure() if index == 1 else None

    def may_write(self, acct):
        """Whether the account may change anything; says why not for one signed in to read mail only."""
        if acct and not acct.write:
            self.say("This account is signed in to read mail only (Access, in Configure > Mail): it cannot send, change or move "
                     "messages, and has no calendar.")
            return False
        return True

    def show_calendar(self):
        if self.current and not self.current.calendar:
            return self.say("This account is signed in without its calendar (Access, in Configure > Mail).")
        if self.calendar is None:
            self.calendar = Calendar(self)
            self.tell_setup()
            self.calendar.show()
        else:
            self.calendar.front()

    def render(self):
        if self.main:
            self.main.render()
        if self.calendar:
            self.calendar.show() if self.calendar.acct not in self.accounts else self.calendar.render()

    def failed(self, e):
        """Says what went wrong (a MailError, or the network's own)."""
        self.note = ""
        self.busy("")
        self.say(m.show(e))

    # -- Signing in (each account its own tokens, in memory only) --

    def sign_in(self):
        if not self.client_id():
            return self.show_main()
        if self.pending:
            return
        uri = self.redirect_uri()
        if not uri:
            return self.say("This OSSys has no page for a sign-in to come back to (it is not running in a browser).")
        scopes = {"read": m.READ_SCOPES, "mail": m.MAIL_SCOPES}.get(self.option("mail.access"), m.SCOPES)
        self.pending = m.SignIn(self.option("mail.login", m.LOGIN), self.option("mail.tenant", "common") or "common", self.client_id(), uri, scopes)
        try:
            wimp.open_url(self.pending.address())
        except (ossys.Error, ossys.CallError) as e:
            self.pending = None
            return self.say(f"Could not open the sign-in page: {m.show(getattr(e, 'code', e))}.")
        self.note = "Waiting for the sign-in in the browser tab..."
        self.render()

    def cancel_sign_in(self):
        self.pending, self.note = None, ""
        self.render()

    def check_sign_in(self):
        p = self.pending
        if p is None:
            return
        try:
            query = net.take_redirect(p.state)
        except OSError as e:
            query = None
            self.note = f"The network is not answering: {m.show(e)}"
        if query is None:
            if time.monotonic() - p.started > SIGN_IN_MINUTES * 60:
                self.pending, self.note = None, "Signing in took too long, and was given up."
                self.render()
            return
        self.pending = None
        self.note = "Signing in..."
        self.busy(self.note)
        try:
            tokens = p.finish(query)
            graph = m.Graph(self.option("mail.graph", m.GRAPH), tokens)
            write, calendar = p.scopes != m.READ_SCOPES, p.scopes == m.SCOPES
            if write:
                me = graph.me()
                user = m.show(me.get("mail") or me.get("userPrincipalName") or me.get("displayName") or "")
            else:
                try:
                    user = m.show(graph.sender())
                except m.MailError:
                    user = ""
                user = user or "Microsoft account"
            # (Signed in again as an account already here: its new tokens, the same windows.)
            acct = next((x for x in self.accounts if x.user.lower() == user.lower()), None)
            if acct:
                acct.tokens, acct.graph, acct.write, acct.calendar = tokens, graph, write, calendar
            else:
                acct = Account(tokens, graph, user, write, calendar)
                self.accounts.append(acct)
            self.current = acct
            self.note = acct.signed_in()
            acct.load_folders()
            self.open_folder(acct, acct.known.get("inbox") or (acct.top[0]["id"] if acct.top else ""), show=False)
        except (m.MailError, OSError, ValueError) as e:
            self.failed(e)
        self.render()
        for w in list(self.windows.values()):
            if isinstance(w, Composer):
                w.remember()
                w.toolbar()

    def choose_account(self, user):
        acct = next((x for x in self.accounts if x.user == user), None)
        if acct and acct is not self.current:
            self.current = acct
            self.note = acct.signed_in()
            if not acct.pages:
                self.open_folder(acct, acct.folder or acct.known.get("inbox", ""), show=False)
            self.render()

    def sign_out(self):
        acct = self.current
        if not acct:
            return

        def go():
            for w in list(self.windows.values()):
                if getattr(w, "acct", None) is acct and not isinstance(w, Calendar):
                    w.close()
            self.accounts.remove(acct)
            self.current = self.accounts[0] if self.accounts else None
            self.note = f"Signed out of {acct.user}. (The mail is still on the server.)"
            self.render()
        self.confirm(f"Sign out of {acct.user}? Its windows close, and signing in again opens the sign-in page.", "Sign out", go)

    # -- Folders, pages and searches --

    def open_folder(self, acct, fid, show=True):
        if not acct or not fid:
            return
        acct.folder, acct.search = fid, ""
        acct.open = acct.chain(fid) + ([fid] if fid in acct.below and fid in acct.open else [])
        acct.pages, acct.page_at = [acct.graph.first_page(fid)], 0
        self.load_page(acct, show)

    def expand(self, acct, fid):
        """Shows (or hides) the folders below one: those above it stay shown."""
        acct.open = acct.chain(fid) + ([] if fid in acct.open else [fid])
        self.render()

    def search(self, acct, words, everywhere):
        if not words.strip():
            return self.open_folder(acct, acct.folder)
        acct.search, acct.search_all = words.strip(), everywhere
        acct.pages, acct.page_at = [acct.graph.search_page("" if everywhere else acct.folder, acct.search)], 0
        self.load_page(acct)

    def load_page(self, acct, show=True):
        try:
            self.busy("Fetching messages...")
            acct.messages, acct.next_page = acct.graph.page(acct.pages[acct.page_at])
            name = "Found" if acct.search else acct.name(acct.folder)
            first = acct.page_at * m.PAGE + 1
            self.note = f"{name}: messages {first} to {first + len(acct.messages) - 1}." if acct.messages else f"{name}: none."
            self.note += " " + acct.signed_in()
        except m.MailError as e:
            self.failed(e)
        if show:
            self.render()

    def turn(self, acct, by):
        if not acct:
            return
        if by > 0 and acct.next_page:
            acct.pages = acct.pages[:acct.page_at + 1] + [acct.next_page]
            acct.page_at += 1
        elif by < 0 and acct.page_at > 0:
            acct.page_at -= 1
        else:
            return
        self.load_page(acct)

    def refresh(self):
        acct = self.current
        if not acct:
            return
        try:
            acct.load_folders()
        except m.MailError as e:
            return self.failed(e)
        self.load_page(acct)

    def folder_menu(self, acct, f):
        self.tb.set("folder-menu", "title", m.show(f.get("displayName"))[:30] or "Folder")
        self.tb.entry("folder-menu", "folders", text="Hide folders in it" if f["id"] in acct.open else "Show folders in it",
                      greyed=not acct.below.get(f["id"]))
        self.show_menu("folder-menu", self.main, (acct, f))

    # -- Messages --

    def read(self, acct, summary):
        if summary.get("isDraft") and acct.write:
            return self.open_draft(acct, summary)
        for w in self.windows.values():
            if isinstance(w, Reader) and w.mid == summary["id"]:
                return w.front()
        w = Reader(self, acct, summary)
        try:
            self.busy("Fetching the message...")
            w.load()
            w.render()
            if not w.msg.get("isRead") and acct.write:
                self.mark(acct, w.msg, True)
                w.toolbar()
        except m.MailError as e:
            w.close()
            return self.failed(e)
        self.busy("")

    def mark(self, acct, msg, read):
        if not self.may_write(acct):
            return
        try:
            acct.graph.mark(msg["id"], read)
        except m.MailError as e:
            return self.failed(e)
        msg["isRead"] = read
        for s in acct.messages:
            if s["id"] == msg["id"]:
                s["isRead"] = read
        self.render()

    def message_menu(self, acct, summary):
        self.tb.entry("list-menu", "message", text=f"Message '{m.show(summary.get('subject'))[:30]}'")
        self.tb.entry("list-message", "read", text="Mark unread" if summary.get("isRead") else "Mark read", greyed=not acct.write)
        for name in ("delete", "move"):
            self.tb.entry("list-message", name, greyed=not acct.write)
        self.show_menu("list-menu", self.main, (acct, summary))

    def move_menu(self, acct, msg, win=None):
        """The Res file's move-menu with every folder, as a tree: a folder with folders in it holds them, its first
        entry itself. Each entry is named by a folder's place in a table; the choice comes back as move-to, its
        path ending in that place."""
        if not self.may_write(acct):
            return
        fids = []

        def entries(folders, depth):
            out = []
            for f in folders:
                name = m.show(f.get("displayName"))[:40] or "?"
                here = f["id"] == acct.folder and not acct.search
                fids.append(f["id"])
                en = {"name": str(len(fids) - 1), "text": name, "event": "move-to", "greyed": here}
                children = acct.below.get(f["id"]) if depth < m.FOLDER_DEPTH else None
                if children:
                    en = {"name": "in" + en["name"], "text": name, "entries": [dict(en, text=f"Into {name}", separator=True), *entries(children, depth + 1)]}
                out.append(en)
            return out
        tree = entries(acct.top, 0)
        if tree:
            self.tb.set_entries("move-menu", tree)
            self.show_menu("move-menu", win, (acct, msg, fids))

    def move(self, acct, msg, fid):
        if not self.may_write(acct):
            return
        try:
            acct.graph.move(msg["id"], fid)
        except m.MailError as e:
            return self.failed(e)
        self.forget(acct, msg["id"])

    def delete(self, acct, msg):
        if not self.may_write(acct):
            return

        def go():
            try:
                if acct.folder_is("deleteditems"):
                    acct.graph.delete(msg["id"])
                else:
                    acct.graph.move(msg["id"], "deleteditems")
            except m.MailError as e:
                return self.failed(e)
            self.forget(acct, msg["id"])
        if acct.folder_is("deleteditems"):
            return self.confirm("This message is in Deleted Items: deleting it here deletes it for good.", "Delete", go)
        go()

    def forget(self, acct, mid):
        """A message has left this folder: its window closes and the page is fetched again."""
        for w in list(self.windows.values()):
            if isinstance(w, Reader) and w.mid == mid:
                w.close()
        if acct.pages:
            self.load_page(acct)

    def remote_picture(self, src):
        try:
            r = net.http_request("GET", src, {"Accept": "image/*"}, timeout=20)
            data = r.read(m.PICTURE_MOST + 1)
            return m.picture_url(r.getheader("Content-Type", ""), data) if r.status == 200 else None
        except OSError:
            return None

    def open_web(self, url):
        try:
            wimp.open_url(url)
        except (ossys.Error, ossys.CallError):
            self.say(f"Could not open {url}")

    # -- Attachments of messages read --

    def fetch_attachment(self, reader, att):
        """An attachment's bytes, or None (having said why)."""
        try:
            self.busy(f"Fetching {m.show(att.get('name'))}...")
            data = reader.acct.graph.attachment_bytes(reader.mid, att["id"])
            self.busy("")
            return data
        except m.MailError as e:
            self.failed(e)
            return None

    def open_attachment(self, reader, att):
        """Opens an attachment as a double-click on a file of its type would: by whoever claimed the type, else by the Filer's run action."""
        data = self.fetch_attachment(reader, att)
        if data is None:
            return
        name = m.safe_name(att.get("name"))
        path = os.path.join(tempfile.mkdtemp(prefix="mail-", dir="/tmp"), name)
        with open(path, "wb") as f:
            f.write(data)
        ext = m.extension(name)
        if ext and wimp.offer_file(path, ext):
            return
        action = next((line.split("\t", 1)[1].split(" ") for line in self.filer("types") if line.split("\t", 1)[0] == ext), None) if ext else None
        if not action:
            return self.say(f"Nothing here opens files of the type '{ext or 'none'}'. The attachment is in {path}, and Save as... keeps it.")
        try:
            start(action + [path], os.path.dirname(path))
        except OSError as e:
            self.say(f"Could not open {name}: {m.show(e.strerror or e)}.")

    def filer(self, *words):
        """A `filer` command's printed lines (the Filer's table of run actions): [] if it cannot be asked."""
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.connect("\0ossys-filer")
                s.sendall(("\t".join(("-",) + words) + "\n").encode())
                reply = b""
                while piece := s.recv(65536):
                    reply += piece
        except OSError:
            return []
        head, _, rest = reply.decode(errors="replace").partition("\n")
        return rest.splitlines() if head == "ok" else []

    def save_attachment(self, reader, att):
        # (The Res file's SaveAs, offering the attachment's name: it reports save-attachment with the whole path.)
        self.tb.set("save-attachment", "file", m.safe_name(att.get("name")))
        box = self.tb.show("save-attachment")
        self.saves[box.id()] = (reader, att)

    def saved(self, target, path):
        if target not in self.saves:
            return
        reader, att = self.saves.pop(target)
        data = self.fetch_attachment(reader, att)
        if data is None:
            return
        try:
            with open(path, "wb") as f:
                f.write(data)
        except OSError as e:
            self.say(f"Could not save {path}: {e.strerror or e}.")

    # -- Writing --

    def compose(self, to="", cc="", subject="", text="", how="new", mid="", files=(), acct=None):
        acct = acct or self.current
        if not acct:
            return self.say("Sign in first.")
        if not self.may_write(acct):
            return None
        w = Composer(self, acct, to, cc, subject, text, how, mid)
        if files:
            self.add_files(w, files)
        return w

    def respond(self, reader, how):
        msg = reader.msg
        subject = m.show(msg.get("subject") or "")
        if how == "forward":
            return self.compose(subject=subject if subject.lower().startswith("fw") else f"Fw: {subject}", how=how, mid=msg["id"], acct=reader.acct)
        sender = m.plain_addresses([msg.get("from")] if msg.get("from") else [])
        cc = ""
        if how == "replyAll":
            mine = reader.acct.user.lower()
            others = [p for p in (msg.get("toRecipients") or []) + (msg.get("ccRecipients") or [])
                      if ((p.get("emailAddress") or {}).get("address") or "").lower() not in (mine, sender.lower())]
            cc = m.plain_addresses(others)
        self.compose(to=sender, cc=cc, subject=subject if subject.lower().startswith("re:") else f"Re: {subject}", how=how, mid=msg["id"], acct=reader.acct)

    def open_draft(self, acct, summary):
        for w in self.windows.values():
            if isinstance(w, Composer) and w.draft == summary["id"]:
                return w.front()
        try:
            self.busy("Fetching the draft...")
            msg = acct.graph.message(summary["id"])
            held = [a for a in acct.graph.attachments(summary["id"]) if not a.get("isInline")] if msg.get("hasAttachments") else []
        except m.MailError as e:
            return self.failed(e)
        self.busy("")
        body = msg.get("body") or {}
        rich = (body.get("contentType") or "").lower() == "html"
        text = m.html_text(body.get("content") or "") if rich else m.show(body.get("content"))
        Composer(self, acct, m.plain_addresses(msg.get("toRecipients")), m.plain_addresses(msg.get("ccRecipients")), m.show(msg.get("subject")),
                 text, draft=msg["id"], held=held, note="This draft had formatting: if its text is changed, it is saved as plain text." if rich else "")

    def attach_box(self, w):
        box = wimp.create_box("Attach a file", "Drag files to the message's window (from a directory, or from your computer), "
                              "or type a file's full path:", "", ["Cancel", "Attach"])
        self.boxes[box.id()] = lambda index, text: self.add_files(w, [text.strip()]) if index == 1 and text.strip() else None

    def add_files(self, w, paths):
        if w.id not in self.windows:
            return
        w.remember()
        refused = []
        for path in paths:
            if not path.startswith("/"):
                refused.append(f"{path}: give its whole path, from /")
                continue
            try:
                st = os.stat(path)
            except OSError as e:
                refused.append(f"{path}: {m.show(e.strerror or e)}")
                continue
            if not os.path.isfile(path):
                refused.append(f"{path}: not a file (a directory cannot be attached)")
            elif st.st_size > m.LARGEST_ATTACHMENT:
                refused.append(f"{path}: {m.size(st.st_size)}, and Microsoft Graph takes attachments of 150 MB at most")
            else:
                w.files.append((path, os.path.basename(path), st.st_size))
        w.toolbar()
        w.status()
        w.check()
        if refused:
            self.say("Not attached:\n" + "\n".join(refused))

    def write_draft(self, w):
        """Puts the message being written on the server as a draft (made, or brought up to date), its new
        attachments with it. MailError if it could not."""
        v = w.remember()
        g = w.acct.graph
        text = w.window.get_text()
        fields = {"subject": v.get("subject", ""), "toRecipients": m.recipients(v.get("to", "")), "ccRecipients": m.recipients(v.get("cc", ""))}
        if not w.draft:
            if w.how == "new":
                made = g.create_draft({**fields, "body": {"contentType": "Text", "content": text}})
                w.draft = made["id"]
            else:
                made = g.create_response(w.how, w.mid)
                w.draft, w.quoted = made["id"], (made.get("body") or {}).get("content") or ""
                g.update_draft(w.draft, {**fields, "body": {"contentType": "HTML", "content": m.with_text(w.quoted, text)}})
        else:
            if w.quoted is not None:
                fields["body"] = {"contentType": "HTML", "content": m.with_text(w.quoted, text)}
            elif text != w.saved[3]:
                fields["body"] = {"contentType": "Text", "content": text}
            g.update_draft(w.draft, fields)
        for aid in w.removed:
            g.remove_attachment(w.draft, aid)
        w.removed = []
        while w.files:
            path, name, total = w.files[0]
            kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
            w.status(f"Sending {name}...")
            try:
                g.attach(w.draft, name, kind, path, total, lambda at, name=name, total=total: w.status(f"Sending {name}: {100 * at // max(total, 1)}%..."))
            except OSError as e:
                raise m.MailError(f"Could not read {path}: {m.show(e.strerror or e)}") from None
            w.files.pop(0)
            w.held.append({"name": name, "size": total, "id": ""})
        # (The draft's attachments as the server has them, with their ids, to be removed by.)
        if any(not a.get("id") for a in w.held):
            w.held = [a for a in g.attachments(w.draft) if not a.get("isInline")]
        w.toolbar()
        w.saved = w.state()
        w.status()
        w.check()

    def save_draft(self, w):
        try:
            w.status("Saving the draft...")
            self.write_draft(w)
        except m.MailError as e:
            w.status()
            self.failed(e)
            return False
        self.tb.set_title(w.window, "Draft - Mail")
        self.note = "The draft is saved, in Drafts."
        self.busy(self.note)
        self.drafts_changed(w.acct)
        return True

    def drafts_changed(self, acct):
        if acct is self.current and acct.pages and not acct.search and acct.folder_is("drafts"):
            self.load_page(acct)

    def send(self, w):
        v = w.remember()
        to, cc, subject = v.get("to", ""), v.get("cc", ""), v.get("subject", "")
        text = w.window.get_text()
        good, bad = m.addresses(to)
        bad += m.addresses(cc)[1]
        if bad:
            return self.say("These are not addresses: " + ", ".join(bad))
        if not good:
            return self.say("Who is it to? Put an address in To.")
        try:
            w.status("Sending...")
            if w.draft or w.files:
                # (With attachments, or once it is a draft: it is sent as the draft on the server.)
                self.write_draft(w)
                w.acct.graph.send_draft(w.draft)
            elif w.how == "new":
                w.acct.graph.send(to, cc, subject, text)
            else:
                w.acct.graph.respond(w.how, w.mid, to, cc, text)
        except m.MailError as e:
            w.status()
            return self.failed(e)
        w.close()
        self.note = f"Sent to {', '.join(good)}."
        self.busy(self.note)
        if w.draft:
            self.drafts_changed(w.acct)

    # -- The calendar --

    def open_event(self, acct, eid):
        for w in self.windows.values():
            if isinstance(w, EventView) and w.eid == eid:
                return w.front()
        w = EventView(self, acct, eid)
        try:
            w.load()
            w.render()
        except m.MailError as e:
            w.close()
            self.failed(e)

    def answer_event(self, view, how):
        try:
            view.acct.graph.answer_event(view.eid, how)
            view.load()
            view.render()
        except m.MailError as e:
            return self.failed(e)
        self.calendar_changed(view.acct)

    def delete_event(self, view):
        ev = view.ev
        meeting = ev.get("isOrganizer") and ev.get("attendees")

        def go():
            try:
                view.acct.graph.delete_event(view.eid, cancel=bool(meeting))
            except m.MailError as e:
                return self.failed(e)
            view.close()
            self.calendar_changed(view.acct)
        self.confirm("Delete it, and tell those invited that it is cancelled?" if meeting else
                     "Delete this event from the calendar?", "Delete", go)

    def calendar_changed(self, acct, eid=""):
        if self.calendar and self.calendar.acct is acct:
            self.calendar.show()
        for w in list(self.windows.values()):
            if isinstance(w, EventView) and w.eid == eid and eid:
                try:
                    w.load()
                    w.render()
                except m.MailError:
                    w.close()

    # -- Events --

    def icon_state(self):
        """The icon's menu as things stand (before the Toolbox or we show it)."""
        tb = self.tb
        tb.entry("icon-menu", "new", greyed=not self.current or not self.current.write)
        tb.entry("icon-menu", "calendar", greyed=bool(self.current) and not self.current.calendar)
        tb.entry("icon-menu", "sign-in", text="Add account" if self.accounts else "Sign in", greyed=bool(self.pending))
        tb.entry("icon-menu", "sign-out", text=f"Sign out of {self.current.user}"[:60] if self.current else "Sign out", greyed=not self.current)

    def icon_menu(self, win=None):
        self.icon_state()
        self.show_menu("icon-menu", win)

    def modified_changed(self):
        """The Res file's Quit says how many messages being written are not saved (asked by Quit, or the session's end)."""
        n = len(self.tb.modified)
        self.tb.set("quit", "message", f"{n} message{'s' if n != 1 else ''} being written {'are' if n != 1 else 'is'} not saved. "
                    f"Quit and lose {'them' if n != 1 else 'it'}?")

    def check_due(self, everything=False):
        """Compares the messages whose text changed with what was saved, once typing has paused (or now)."""
        now = time.monotonic()
        for wid, due in list(self.checking.items()):
            w = self.windows.get(wid)
            if not isinstance(w, Composer):
                self.checking.pop(wid, None)
            elif everything or due <= now:
                w.check()

    def leave(self):
        raise SystemExit(0)

    def named(self, e):
        """An event the Res file names: the icon, a menu's choice, a box's answer, the save box, the event form."""
        win, row = self.menu_for
        actions = {"mailbox": self.show_main, "calendar": self.show_calendar, "compose": self.compose, "configure": self.configure,
                   "sign-in": self.sign_in, "sign-out": self.sign_out, "quit.quit": self.leave}
        if e.name in actions:
            actions[e.name]()
        elif e.name == "icon.dropped":
            paths = [p for p in e.value.split("\n") if p.startswith("/")]
            if paths:
                self.compose(files=paths)
        elif e.name == "move-to" and row:
            acct, msg, fids = row
            n = e.component.rpartition("/")[2]
            if n.isdigit() and int(n) < len(fids):
                self.move(acct, msg, fids[int(n)])
        elif e.name == "remove-attachment" and row:
            n = e.component.partition("/")[0]
            if isinstance(win, Composer) and win.id in self.windows and n.isdigit() and int(n) < len(row):
                win.remove(row[int(n)])
        elif e.name == "save-attachment":
            self.saved(e.wimp["target"], e.value)
        elif e.name.startswith("dcs."):
            w = self.windows.get(e.window if e.window is None or isinstance(e.window, int) else e.window.id())
            if isinstance(w, Composer):
                w.answered(e.name[4:])
        elif e.object in ("message-menu", "attachment-file"):
            if isinstance(win, Reader) and win.id in self.windows:
                win.chosen(e.component, row)
        elif e.object == "folder-menu" and row:
            acct, f = row
            {"open": lambda: self.open_folder(acct, f["id"]), "folders": lambda: self.expand(acct, f["id"]), "refresh": self.refresh}[e.component]()
        elif e.object == "list-message" and row:
            acct, summary = row
            {"open": lambda: self.read(acct, summary), "read": lambda: self.mark(acct, summary, not summary.get("isRead")),
             "delete": lambda: self.delete(acct, summary), "move": lambda: self.move_menu(acct, summary, self.main)}[e.component]()
        elif e.name == "list-menu.refresh.chosen":
            self.refresh()
        elif e.object == "event":
            form = self.windows.get(e.window.id) if e.window is not None else None
            if form and e.name.endswith(".clicked"):
                form.button(e.component)
            elif form and e.name.endswith(".closed"):
                form.closed()

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        win = self.windows.get(target)
        # (Before the Toolbox decides whether to ask: messages whose text changed are compared with what was saved.)
        if kind in ("quit-request", "menu-choice"):
            self.check_due(everything=True)
        elif kind == "close-request" and isinstance(win, Composer):
            win.check()
        if kind == "icon-click":
            self.icon_state()
        e = self.tb.event(event)
        if e is None:
            return
        if e.name:
            return self.named(e)
        if kind == "file-offered":
            self.show_calendar() if event["text"] == CALENDAR else self.show_main()
        elif kind == "item-drop" and win:
            win.drop([p for p in event["text"].split("\n") if p.startswith("/")])
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "window-menu" and win:
            win.menu(event["text"])
        elif kind == "form-button" and win:
            win.button(event["text"])
        elif kind == "form-changed" and win:
            win.changed(event["text"])
        elif kind == "window-changed" and isinstance(win, Composer):
            win.text_changed()
        elif kind == "key-press" and win:
            win.key(event["text"])
        elif kind == "close-request" and win:
            win.close_request()
        elif kind == "box-choice" and target in self.boxes:
            answer = self.boxes.pop(target)
            if answer:
                answer(event["index"], event["text"])
        elif kind == "window-closed":
            if win:
                win.closed()
            self.boxes.pop(target, None)

    def main_loop(self):
        while True:
            wait = 500 if self.pending else -1
            if self.checking:
                soon = max(0, int((min(self.checking.values()) - time.monotonic()) * 1000) + 1)
                wait = soon if wait < 0 else min(wait, soon)
            event = wimp.poll(wait)
            self.check_due()
            if event["kind"] != "none":
                try:
                    self.handle(event)
                except m.MailError as e:
                    self.failed(e)
            self.check_sign_in()


def main():
    calendar = "--calendar" in sys.argv[1:]
    # If Mail is already running, it shows its window (or the calendar) and this one has nothing to do.
    if wimp.offer_file(CALENDAR if calendar else "/", CLAIM):
        return
    app = Mail()
    app.show_calendar() if calendar else app.show_main()
    app.main_loop()


if __name__ == "__main__":
    main()
