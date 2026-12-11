"""Mail's workings that are not windows: signing in (OAuth 2.0 with PKCE, as a single-page
application), Microsoft Graph's calls (mail and the calendar), and making what a server sent fit to show.

Escaping rule: everything from the server (names, addresses, subjects, bodies, attachment names)
goes into a document only through esc() or clean_html(), and a link's target is a number into a
table kept by the program, never text from a message.
"""

import base64
import calendar
import hashlib
import html
import html.parser
import json
import re
import secrets
import time
import urllib.parse

from ossys import net

LOGIN = "https://login.microsoftonline.com"
GRAPH = "https://graph.microsoft.com/v1.0"
SCOPES = "openid profile offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite"
# What a sign-in asks for where an organisation lets its people consent to less: mail without the calendar,
# or mail to read only.
MAIL_SCOPES = "openid profile offline_access User.Read Mail.ReadWrite Mail.Send"
READ_SCOPES = "offline_access Mail.Read"
PAGE = 25
# Graph's limits on attachments: under 3 MB, one request with the bytes in it;
# from 3 MB to 150 MB, an upload session, in pieces of under 4 MB (these are 3.125 MiB). The message as a
# whole may be no larger than the mailbox allows (Exchange Online: 35 MB unless an administrator raised it,
# 150 MB at most).
SMALL_ATTACHMENT = 3_000_000
LARGEST_ATTACHMENT = 150 * 1024 * 1024
UPLOAD_PIECE = 10 * 320 * 1024
# Folders below the top level fetched at sign-in (all of them, as far as this, for the tree and Move to...).
FOLDERS_MOST, FOLDER_DEPTH = 300, 6
EVENTS_MOST = 500
# What one document may hold (a call carries at most a mebibyte), and pictures in it.
BODY_MOST = 400_000
PICTURES_MOST = 500_000
PICTURE_MOST = 300_000
PICTURE_TYPES = ("image/png", "image/gif", "image/jpeg", "image/webp")


class MailError(Exception):
    """Something Mail could not do, said plainly."""


def show(s):
    """Text as it may be shown (no control characters but new lines and tabs)."""
    return "".join(c if c in "\n\t" or (ord(c) >= 32 and not 0x7f <= ord(c) < 0xa0) else " " for c in str(s or ""))


def esc(s):
    """Text from the server as HTML. The only way plain text goes into a document."""
    return html.escape(show(s), quote=True)


# ---- Signing in ----

class SignIn:
    """One sign-in under way: the address to open, and what to send for the code that comes back."""

    def __init__(self, login, tenant, client_id, redirect_uri, scopes=SCOPES):
        self.login, self.tenant, self.client_id, self.redirect_uri = login.rstrip("/"), tenant, client_id, redirect_uri
        self.scopes = scopes
        self.verifier = secrets.token_urlsafe(48)
        self.state = secrets.token_urlsafe(24)
        self.started = time.monotonic()

    def challenge(self):
        return base64.urlsafe_b64encode(hashlib.sha256(self.verifier.encode()).digest()).rstrip(b"=").decode()

    def address(self):
        return f"{self.login}/{urllib.parse.quote(self.tenant, safe='')}/oauth2/v2.0/authorize?" + urllib.parse.urlencode({
            "client_id": self.client_id, "response_type": "code", "redirect_uri": self.redirect_uri, "response_mode": "query",
            "scope": self.scopes, "state": self.state, "code_challenge": self.challenge(), "code_challenge_method": "S256",
            "prompt": "select_account"})

    def finish(self, query):
        """The tokens for what came back to the redirect URI (its query), or MailError."""
        got = dict(urllib.parse.parse_qsl(query))
        if got.get("state") != self.state:
            raise MailError("The answer from the sign-in page was not for this sign-in.")
        if "error" in got:
            raise MailError(f"Signing in did not work: {show(got.get('error_description') or got['error'])}")
        if not got.get("code"):
            raise MailError("The sign-in page sent back no code.")
        tokens = Tokens(self.login, self.tenant, self.client_id, self.redirect_uri, self.scopes)
        tokens.ask({"grant_type": "authorization_code", "code": got["code"], "redirect_uri": self.redirect_uri,
                    "code_verifier": self.verifier, "scope": self.scopes})
        return tokens


class Tokens:
    """The access token, renewed with the refresh token as it runs out. Kept in memory only."""

    def __init__(self, login, tenant, client_id, redirect_uri, scopes=SCOPES):
        self.login, self.tenant, self.client_id, self.redirect_uri = login, tenant, client_id, redirect_uri
        self.scopes = scopes
        self.access, self.refresh_token, self.until = "", "", 0.0

    def ask(self, form):
        form = {"client_id": self.client_id, **form}
        try:
            r = net.http_request("POST", f"{self.login}/{urllib.parse.quote(self.tenant, safe='')}/oauth2/v2.0/token",
                                 {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
                                 urllib.parse.urlencode(form), timeout=30)
            answer = json.loads(r.read() or b"{}")
        except (OSError, ValueError) as e:
            raise MailError(f"Could not reach the sign-in service: {show(e)}") from None
        if r.status != 200 or "access_token" not in answer:
            raise MailError(f"The sign-in service refused: {show(answer.get('error_description') or answer.get('error') or r.status)}")
        self.access = answer["access_token"]
        self.refresh_token = answer.get("refresh_token", self.refresh_token)
        self.until = time.monotonic() + max(60, int(answer.get("expires_in", 3600))) - 60

    def renew(self):
        if not self.refresh_token:
            raise MailError("The sign-in has run out: sign in again.")
        self.ask({"grant_type": "refresh_token", "refresh_token": self.refresh_token, "scope": self.scopes})

    def bearer(self):
        if time.monotonic() >= self.until:
            self.renew()
        return self.access


# ---- Microsoft Graph ----

class Graph:
    """Calls on Microsoft Graph, made by the browser's fetch (Graph allows cross-origin requests)."""

    def __init__(self, base, tokens):
        self.base, self.tokens = base.rstrip("/"), tokens
        parts = urllib.parse.urlsplit(self.base)
        self.origin = f"{parts.scheme}://{parts.netloc}/"

    def url(self, path):
        url = path if "://" in path else self.base + path
        # (The token goes only to Graph: a next page's address is the server's, and is checked.)
        if not url.startswith(self.origin):
            raise MailError("The server pointed somewhere other than Microsoft Graph.")
        return url

    def call(self, method, path, body=None, raw=False, extra=None):
        url = self.url(path)
        data = b"" if body is None else json.dumps(body).encode()
        for attempt in range(2):
            headers = {"Authorization": f"Bearer {self.tokens.bearer()}", "Accept": "application/json", **(extra or {})}
            if body is not None:
                headers["Content-Type"] = "application/json"
            try:
                r = net.http_request(method, url, headers, data, timeout=60)
                content = r.read()
            except OSError as e:
                raise MailError(f"Could not reach Microsoft Graph: {show(e)}") from None
            if r.status == 401 and attempt == 0:
                self.tokens.renew()
                continue
            break
        if r.status >= 400:
            try:
                said = json.loads(content)["error"]["message"]
            except (ValueError, KeyError, TypeError):
                said = r.reason
            raise MailError(f"Microsoft Graph said {r.status}: {show(said)}")
        if raw:
            return content
        return json.loads(content) if content.strip() else {}

    def get(self, path, **query):
        return self.call("GET", path + ("?" + urllib.parse.urlencode(query) if query else ""))

    # -- What Mail asks --

    def me(self):
        return self.get("/me", **{"$select": "displayName,mail,userPrincipalName"})

    def sender(self):
        """The account's address where /me may not be read (signed in to read mail only): who sent a message
        of Sent Items, or "" when there is none."""
        got = self.get("/me/mailFolders/sentitems/messages", **{"$top": "1", "$select": "from"}).get("value", [])
        return ((got[0].get("from") or {}).get("emailAddress") or {}).get("address", "") if got else ""

    FOLDER_FIELDS = "id,displayName,unreadItemCount,totalItemCount,childFolderCount"

    def folders(self):
        """The top-level folders, and each one's folders below it as far as FOLDER_DEPTH (FOLDERS_MOST in all):
        (top, {parent id: [folder, ...]})."""
        top = self.get("/me/mailFolders", **{"$top": "100", "$select": self.FOLDER_FIELDS}).get("value", [])
        below, count, level = {}, len(top), [f for f in top if f.get("childFolderCount")]
        for _ in range(FOLDER_DEPTH):
            following = []
            for f in level:
                if count >= FOLDERS_MOST:
                    break
                got = self.get(f"/me/mailFolders/{q(f['id'])}/childFolders", **{"$top": "100", "$select": self.FOLDER_FIELDS}).get("value", [])
                got = got[:FOLDERS_MOST - count]
                count += len(got)
                below[f["id"]] = sorted(got, key=lambda c: c.get("displayName", "").lower())
                following += [c for c in got if c.get("childFolderCount")]
            level = following
            if not level:
                break
        return top, below

    def folder_id(self, well_known):
        return self.get(f"/me/mailFolders/{well_known}", **{"$select": "id"}).get("id", "")

    SUMMARY = "id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,isDraft"

    def first_page(self, folder):
        return self.url(f"/me/mailFolders/{q(folder)}/messages?" + urllib.parse.urlencode({
            "$top": str(PAGE), "$select": self.SUMMARY, "$orderby": "receivedDateTime desc"}))

    def search_page(self, folder, words):
        """The first page of messages that match what was typed, in one folder ("" for all mail). Graph's
        $search takes no $orderby: it gives them newest first itself."""
        words = " ".join(re.sub(r'["\\]', " ", words).split())
        where = f"/me/mailFolders/{q(folder)}/messages" if folder else "/me/messages"
        return self.url(where + "?" + urllib.parse.urlencode({"$search": f'"{words}"', "$top": str(PAGE), "$select": self.SUMMARY}))

    def page(self, url):
        """A page of messages, and the address of the next (older) one, or ""."""
        got = self.call("GET", url)
        return got.get("value", []), got.get("@odata.nextLink", "")

    def message(self, mid):
        return self.get(f"/me/messages/{q(mid)}", **{"$select": "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,hasAttachments,isRead,isDraft"})

    def attachments(self, mid):
        got = self.get(f"/me/messages/{q(mid)}/attachments", **{"$select": "id,name,contentType,size,isInline"})
        return got.get("value", [])

    def attachment(self, mid, aid):
        """One attachment whole: its contentId and contentBytes (a file attachment's)."""
        return self.get(f"/me/messages/{q(mid)}/attachments/{q(aid)}")

    def attachment_bytes(self, mid, aid):
        return self.call("GET", f"/me/messages/{q(mid)}/attachments/{q(aid)}/$value", raw=True)

    def mark(self, mid, read):
        self.call("PATCH", f"/me/messages/{q(mid)}", {"isRead": bool(read)})

    def move(self, mid, folder):
        self.call("POST", f"/me/messages/{q(mid)}/move", {"destinationId": folder})

    def delete(self, mid):
        self.call("DELETE", f"/me/messages/{q(mid)}")

    def send(self, to, cc, subject, text):
        self.call("POST", "/me/sendMail", {"message": {
            "subject": subject, "body": {"contentType": "Text", "content": text},
            "toRecipients": recipients(to), "ccRecipients": recipients(cc)}, "saveToSentItems": True})

    def respond(self, how, mid, to, cc, text):
        """Reply, reply to all, or forward (`how`: "reply", "replyAll", "forward"): the server adds the message replied to."""
        comment = "<br>".join(esc(line) for line in text.split("\n"))
        if how == "forward":
            body = {"comment": comment, "toRecipients": recipients(to), "message": {"ccRecipients": recipients(cc)}}
        else:
            body = {"comment": comment, "message": {"toRecipients": recipients(to), "ccRecipients": recipients(cc)}}
        self.call("POST", f"/me/messages/{q(mid)}/{how}", body)

    # -- Drafts (kept in Drafts on the server) and their attachments --

    def create_draft(self, fields):
        """A new draft in Drafts: fields as message() gives them (subject, body, toRecipients, ccRecipients)."""
        return self.call("POST", "/me/messages", fields)

    def create_response(self, how, mid):
        """A draft of a reply, reply to all or forward ("reply", "replyAll", "forward"), its body the server's
        (the message answered, quoted)."""
        verb = {"reply": "createReply", "replyAll": "createReplyAll", "forward": "createForward"}[how]
        return self.call("POST", f"/me/messages/{q(mid)}/{verb}", {})

    def update_draft(self, mid, fields):
        self.call("PATCH", f"/me/messages/{q(mid)}", fields)

    def send_draft(self, mid):
        self.call("POST", f"/me/messages/{q(mid)}/send")

    def remove_attachment(self, mid, aid):
        self.call("DELETE", f"/me/messages/{q(mid)}/attachments/{q(aid)}")

    def attach(self, mid, name, kind, path, total, progress=None):
        """Attaches the file at `path` (`total` bytes) to draft `mid`: in the request itself under 3 MB,
        else through an upload session, a piece at a time, without the token (its address is the
        server's own, already authorised). `progress(sent)` is told as pieces go."""
        if total < SMALL_ATTACHMENT:
            with open(path, "rb") as f:
                data = f.read(SMALL_ATTACHMENT)
            self.call("POST", f"/me/messages/{q(mid)}/attachments", {
                "@odata.type": "#microsoft.graph.fileAttachment", "name": name, "contentType": kind,
                "contentBytes": base64.b64encode(data).decode()})
            return
        session = self.call("POST", f"/me/messages/{q(mid)}/attachments/createUploadSession",
                            {"AttachmentItem": {"attachmentType": "file", "name": name, "size": total, "contentType": kind}})
        upload = session.get("uploadUrl") or ""
        if not upload.startswith("https://"):
            raise MailError("Microsoft Graph gave no address to upload the attachment to.")
        at = 0
        with open(path, "rb") as f:
            while at < total:
                piece = f.read(min(UPLOAD_PIECE, total - at))
                if not piece:
                    raise MailError(f"{show(name)} became shorter while it was being sent.")
                try:
                    r = net.http_request("PUT", upload, {"Content-Type": "application/octet-stream",
                                                          "Content-Range": f"bytes {at}-{at + len(piece) - 1}/{total}"}, piece, timeout=120)
                    content = r.read()
                except OSError as e:
                    raise MailError(f"Could not upload {show(name)}: {show(e)}") from None
                if r.status not in (200, 201):
                    try:
                        said = json.loads(content)["error"]["message"]
                    except (ValueError, KeyError, TypeError):
                        said = r.reason
                    raise MailError(f"Uploading {show(name)} was refused ({r.status}): {show(said)}")
                at += len(piece)
                if progress:
                    progress(at)

    # -- The calendar (times asked for and given in UTC: see when_utc and local_iso) --

    UTC = {"Prefer": 'outlook.timezone="UTC"'}
    EVENT_FIELDS = ("id,subject,start,end,isAllDay,location,organizer,isOrganizer,responseStatus,responseRequested,"
                    "attendees,isCancelled,showAs,body,webLink")

    def events(self, start, end):
        """The events from `start` to `end` (seconds since the epoch), each occurrence of a repeating one
        on its own, at most EVENTS_MOST."""
        url = self.url("/me/calendarView?" + urllib.parse.urlencode({
            "startDateTime": utc_iso(start), "endDateTime": utc_iso(end), "$top": "100", "$orderby": "start/dateTime",
            "$select": "id,subject,start,end,isAllDay,location,isOrganizer,responseStatus,isCancelled,showAs"}))
        found = []
        while url and len(found) < EVENTS_MOST:
            got = self.call("GET", url, extra=self.UTC)
            found += got.get("value", [])
            url = got.get("@odata.nextLink", "")
        return found[:EVENTS_MOST]

    def event(self, eid):
        return self.call("GET", f"/me/events/{q(eid)}?" + urllib.parse.urlencode({"$select": self.EVENT_FIELDS}), extra=self.UTC)

    def create_event(self, fields):
        return self.call("POST", "/me/events", fields, extra=self.UTC)

    def update_event(self, eid, fields):
        self.call("PATCH", f"/me/events/{q(eid)}", fields, extra=self.UTC)

    def delete_event(self, eid, cancel=False):
        """Takes an event out of the calendar; the organiser of a meeting cancels it (the attendees are told)."""
        if cancel:
            self.call("POST", f"/me/events/{q(eid)}/cancel", {"comment": ""})
        else:
            self.call("DELETE", f"/me/events/{q(eid)}")

    def answer_event(self, eid, how):
        """Answers an invitation: "accept", "tentativelyAccept" or "decline" (the organiser is told)."""
        self.call("POST", f"/me/events/{q(eid)}/{how}", {"sendResponse": True})


def q(part):
    """A part of a path as it may be put in one (ids from the server)."""
    return urllib.parse.quote(str(part), safe="")


ADDRESS = re.compile(r"^[^@\s<>\"',;]+@[^@\s<>\"',;]+\.[^@\s<>\"',;]+$")


def addresses(typed):
    """The addresses in what was typed (separated by commas, semicolons or spaces): (good, bad)."""
    good, bad = [], []
    for word in re.split(r"[,;\s]+", typed or ""):
        word = word.strip().strip("<>")
        if word:
            (good if ADDRESS.match(word) else bad).append(word)
    return good, bad


def recipients(typed):
    return [{"emailAddress": {"address": a}} for a in addresses(typed)[0]]


def who(person, full=False):
    """A sender or recipient ({"emailAddress": {"name", "address"}}) as text."""
    e = (person or {}).get("emailAddress") or {}
    name, address = show(e.get("name", "")).strip(), show(e.get("address", "")).strip()
    if full and name and address and name != address:
        return f"{name} <{address}>"
    return name or address or "(nobody)"


def everyone(people):
    return ", ".join(who(p, True) for p in people or [])


def plain_addresses(people):
    return ", ".join(show((p.get("emailAddress") or {}).get("address", "")) for p in people or [] if (p.get("emailAddress") or {}).get("address"))


def when(stamp, full=False):
    """A time from the server ("2026-12-01T10:20:30Z") in the local time zone."""
    try:
        local = time.localtime(calendar.timegm(time.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S")))
    except (ValueError, TypeError, OverflowError):
        return show(stamp)
    if full:
        return time.strftime("%a %d %b %Y %H:%M", local)
    if local[:3] == time.localtime()[:3]:
        return time.strftime("%H:%M", local)
    return time.strftime("%d %b %Y", local)


def utc_iso(seconds):
    """A moment as Graph takes it, in UTC: "2026-12-01T10:20:30"."""
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds))


def event_time(stamp):
    """A calendar time as Graph gave it ({"dateTime", "timeZone"}, which we asked to be UTC) as seconds
    since the epoch, or None."""
    try:
        return calendar.timegm(time.strptime((stamp or {}).get("dateTime", "")[:19], "%Y-%m-%dT%H:%M:%S"))
    except (ValueError, TypeError, OverflowError, AttributeError):
        return None


def event_span(ev):
    """When an event is, here: (start, end) in seconds since the epoch, for an all-day event local
    midnights (its days are the days it was given, whatever the time zone)."""
    if ev.get("isAllDay"):
        days = []
        for key in ("start", "end"):
            try:
                y, mo, d = (int(x) for x in ((ev.get(key) or {}).get("dateTime") or "")[:10].split("-"))
                days.append(time.mktime((y, mo, d, 0, 0, 0, 0, 0, -1)))
            except (ValueError, TypeError):
                return None, None
        return days[0], days[1]
    return event_time(ev.get("start")), event_time(ev.get("end"))


def local_moment(day, hhmm):
    """What was typed (a day "2026-12-03" and a time "14:30") as seconds since the epoch, in the
    local time zone (TZ); MailError if it is not a day and a time."""
    try:
        y, mo, d = (int(x) for x in day.strip().split("-"))
        h, mi = (int(x) for x in (hhmm.strip() or "00:00").split(":"))
        if not (1 <= mo <= 12 and 1 <= d <= 31 and 0 <= h <= 23 and 0 <= mi <= 59):
            raise ValueError
        return time.mktime((y, mo, d, h, mi, 0, 0, 0, -1))
    except (ValueError, TypeError, OverflowError):
        raise MailError(f"'{show(day)} {show(hhmm)}' is not a day and a time (write them as 2026-12-03 and 14:30).") from None


def event_fields(subject, start, end, all_day, place, attendees, notes):
    """An event as Graph takes it, from local moments (seconds since the epoch). A timed event goes in
    UTC; an all-day one as its dates, from the first day's midnight to the midnight after the last."""
    if end < start:
        raise MailError("The event ends before it starts.")
    if all_day:
        first, last = time.localtime(start), time.localtime(end)
        after = time.localtime(time.mktime((last[0], last[1], last[2] + 1, 12, 0, 0, 0, 0, -1)))
        span = {"start": {"dateTime": time.strftime("%Y-%m-%dT00:00:00", first), "timeZone": "UTC"},
                "end": {"dateTime": time.strftime("%Y-%m-%dT00:00:00", after), "timeZone": "UTC"}}
    else:
        span = {"start": {"dateTime": utc_iso(start), "timeZone": "UTC"}, "end": {"dateTime": utc_iso(end), "timeZone": "UTC"}}
    return {"subject": subject, **span, "isAllDay": bool(all_day), "location": {"displayName": place},
            "attendees": [{"emailAddress": {"address": a}, "type": "required"} for a in addresses(attendees)[0]],
            "body": {"contentType": "Text", "content": notes}}


def html_text(markup):
    """An HTML body as plain text (a draft's, to go on writing it): its words, with lines where blocks end."""

    class Text(html.parser.HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.out, self.skip = [], 0

        def handle_starttag(self, tag, attrs):
            if tag in ("script", "style", "head", "title"):
                self.skip += 1
            elif tag in ("br", "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "blockquote", "hr"):
                self.out.append("\n")

        def handle_endtag(self, tag):
            if tag in ("script", "style", "head", "title"):
                self.skip = max(0, self.skip - 1)

        def handle_data(self, data):
            if not self.skip:
                self.out.append(re.sub(r"[ \t\r\n]+", " ", data))

    t = Text()
    t.feed(markup[:BODY_MOST])
    t.close()
    return re.sub(r"\n[ \t]+", "\n", re.sub(r"\n{3,}", "\n\n", "".join(t.out))).strip("\n ")


def with_text(markup, text):
    """A reply's or forward's body (HTML, the server's, quoting what it answers) with what was written put first."""
    ours = "<div>" + "<br>".join(esc(line) for line in text.split("\n")) + "</div><br>"
    at = re.search(r"<body[^>]*>", markup, re.I)
    return markup[:at.end()] + ours + markup[at.end():] if at else ours + markup


def size(n):
    n = int(n or 0)
    return f"{n} bytes" if n < 1024 else f"{n / 1024:.0f} KB" if n < 1 << 20 else f"{n / (1 << 20):.1f} MB"


def safe_name(name):
    """An attachment's name as a file name here: no directories, nothing hidden, not empty."""
    name = re.sub(r"[/\\\x00-\x1f]", "_", show(name)).strip().lstrip(".") or "attachment"
    return name[:120]


def extension(name):
    m = re.search(r"\.([A-Za-z0-9]{1,15})$", name)
    return m.group(1).lower() if m else ""


# ---- Bodies ----

def plain_body(text, link):
    """A text body as HTML: escaped, its lines kept, addresses made links (`link(url)` gives the link's HTML)."""
    out = []
    for line in show(text).replace("\r\n", "\n").split("\n"):
        parts, at = [], 0
        for m in re.finditer(r"\b(?:https?://|mailto:)[^\s<>\"']+", line):
            url = m.group(0).rstrip(".,;:!?)]}'")
            parts.append(esc(line[at:m.start()]))
            parts.append(link(url, esc(url)))
            at = m.start() + len(url)
        parts.append(esc(line[at:]))
        out.append("".join(parts))
    return "<div>" + "<br>".join(out) + "</div>"


# Kept as they are (with none of their attributes but those below); anything else is replaced by its contents.
KEEP = {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "hr", "br",
        "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "a", "em", "strong", "b", "i", "u", "s", "del", "ins",
        "code", "sub", "sup", "small", "span", "img", "center", "font"}
# Dropped with everything in them.
DROP = {"script", "style", "head", "title", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "svg", "math",
        "canvas", "audio", "video", "select", "textarea", "button", "noscript", "noembed", "noframes", "xml", "map", "dialog"}
VOID = {"br", "hr", "img", "input", "meta", "link", "base", "embed", "area", "param", "source", "track", "wbr", "col"}
# (Shown as a plain run of text.)
PLAIN = {"center": "div", "font": "span"}


def clean_html(markup, link, picture):
    """An HTML body cut down to what may be shown: the allowed elements, no attributes but a few
    numbers and pictures' alt text, each link's target replaced by `link(url, label_html)` (which
    returns the link's HTML), each picture's source given to `picture(src)` (which returns a data:
    URL to show, or None to leave its alt text). The desktop cleans what this gives again, strictly
    (packages/desktop/src/document.ts): this is the first wall, not the only one."""

    class Cleaner(html.parser.HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.out, self.skip, self.open, self.link_at = [], [], [], None

        def handle_starttag(self, tag, attrs):
            self.start(tag, attrs, False)

        def handle_startendtag(self, tag, attrs):
            self.start(tag, attrs, True)

        def start(self, tag, attrs, closed):
            if self.skip:
                if tag == self.skip[-1] and not closed and tag not in VOID:
                    self.skip.append(tag)
                return
            if tag in DROP:
                if not closed and tag not in VOID:
                    self.skip.append(tag)
                return
            if tag not in KEEP:
                return
            a = {k.lower(): (v or "") for k, v in attrs}
            if tag == "img":
                src = picture(a.get("src", "").strip())
                alt = show(a.get("alt", ""))[:300]
                if src:
                    dims = "".join(f' {k}="{a[k]}"' for k in ("width", "height") if re.fullmatch(r"\d{1,4}", a.get(k, "").strip()))
                    self.out.append(f'<img src="{html.escape(src, quote=True)}" alt="{esc(alt)}"{dims}>')
                elif alt.strip():
                    self.out.append(f"<small>[{esc(alt)}]</small>")
                return
            if tag == "a":
                if self.link_at is not None:
                    self.end_link()
                self.link_at = (len(self.out), a.get("href", "").strip())
                return
            if tag in ("br", "hr"):
                self.out.append(f"<{tag}>")
                return
            name = PLAIN.get(tag, tag)
            extra = "".join(f' {k}="{a[k]}"' for k in ("colspan", "rowspan") if tag in ("td", "th") and re.fullmatch(r"\d{1,3}", a.get(k, "").strip()))
            self.out.append(f"<{name}{extra}>")
            self.open.append(tag)

        def end_link(self):
            at, href = self.link_at
            self.link_at = None
            label = "".join(self.out[at:])
            del self.out[at:]
            self.out.append(link(href, label) if href and not href.startswith("#") else label)

        def handle_endtag(self, tag):
            if self.skip:
                if tag == self.skip[-1]:
                    self.skip.pop()
                return
            if tag == "a":
                if self.link_at is not None:
                    self.end_link()
                return
            if tag in self.open:
                while self.open:
                    last = self.open.pop()
                    self.out.append(f"</{PLAIN.get(last, last)}>")
                    if last == tag:
                        break

        def handle_data(self, data):
            if not self.skip:
                self.out.append(esc(data))

        def finish(self):
            self.close()
            if self.link_at is not None:
                self.end_link()
            while self.open:
                last = self.open.pop()
                self.out.append(f"</{PLAIN.get(last, last)}>")
            return "".join(self.out)

    c = Cleaner()
    c.feed(markup[:BODY_MOST])
    return c.finish()


def picture_url(kind, data):
    """Bytes of a picture as a data: URL, or None if it is not a kind shown or is too large."""
    kind = (kind or "").split(";")[0].strip().lower()
    if kind == "image/jpg":
        kind = "image/jpeg"
    if kind not in PICTURE_TYPES or not data or len(data) > PICTURE_MOST:
        return None
    return f"data:{kind};base64," + base64.b64encode(data).decode()


DATA_PICTURE = re.compile(r"^data:(image/(?:png|gif|jpeg|webp));base64,[A-Za-z0-9+/=\s]+$", re.I)
