"""Chat's workings that are not windows and belong to no one service: making what a server sent fit
to show (esc, the Markdown renderer, links, pictures, file names), the way requests reach a server
(the browser's fetch, or Python's own HTTP through the relay), the reader of a server's events, and
the model every protocol fills (teams, channels, posts, people). A protocol (mattermost.py) speaks
to one kind of server in these terms; the windows (!RunImage.py) know only these.

Escaping rule: everything from a server (names, messages, file names, emoji names, link titles, its
error text) goes into a document only through esc() or render(), which escapes each run of text as
it goes and makes its own tags; a link's target is a number into a table kept by the program, never
text from a message; pictures are bytes the program fetched itself, checked here, shown as data.

Tokens and passwords are never kept here, written to a file or put in a message: a protocol holds
its token in memory, and errors are made without it.
"""

import base64
import collections
import html
import http.client
import json
import re
import ssl
import threading
import time
import urllib.parse

from ossys import net

# What one post may be (Mattermost's own limit is 16383 characters), how deep quotes and lists go,
# how many lines a post's blocks may have, and the longest address made a link.
POST_MOST = 20_000
LINES_MOST = 2_000
DEPTH_MOST = 4
LINK_MOST = 2_048
# Pictures: each one at most this (a server's thumbnail is far smaller), all of a document's at most
# that (a document goes to the desktop in one call, of at most a mebibyte).
PICTURE_MOST = 300_000
PICTURES_MOST = 600_000
# Posts a channel's window shows at once (older ones by Older), and a page fetched.
SHOWN_MOST = 200
PAGE = 60
# The reader's pause after a lost connection: 1 s, doubling to 30 s.
RETRY_FIRST, RETRY_MOST = 1.0, 30.0
USER_AGENT = "OSSys-Chat/0.1"


class ChatError(Exception):
    """Something Chat could not do, said plainly (never with a token or a password in it)."""


class SignedOut(ChatError):
    """The server no longer takes the sign-in (a token revoked, a session ended)."""


class Unreachable(ChatError):
    """The request did not reach the server (or its answer could not be read)."""


def show(s):
    """Text as it may be shown (no control characters but new lines and tabs, no direction overrides)."""
    return "".join(c if c in "\n\t" or (ord(c) >= 32 and not 0x7f <= ord(c) < 0xa0 and not 0x202a <= ord(c) <= 0x202e
                                         and not 0x2066 <= ord(c) <= 0x2069) else " " for c in str(s or ""))


def esc(s):
    """Text from a server as HTML. The only way plain text goes into a document."""
    return html.escape(show(s), quote=True)


def one_line(s, most=200):
    """Text on one line, cut short (for a title, a notification, a menu)."""
    s = " ".join(show(s).split())
    return s if len(s) <= most else s[:most - 1] + "\u2026"


# ---- Links ----

def safe_url(url):
    """An address from a message as it may be opened (http: or https:, of a sane length, no spaces),
    "www." made https:; None for anything else (javascript:, data:, file:, mailto:, relative ones)."""
    url = show(url).strip()
    if not url or len(url) > LINK_MOST or any(c.isspace() for c in url):
        return None
    if url.lower().startswith("www."):
        url = "https://" + url
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None
    return url


def host_shown(url):
    """An address's host as it should be seen: its ASCII form, so a name made of look-alike letters
    of another script shows as the xn-- name it is. "" if it cannot be had."""
    try:
        host = urllib.parse.urlsplit(url).hostname or ""
    except ValueError:
        return ""
    try:
        return host.encode("idna").decode("ascii")
    except (UnicodeError, ValueError):
        return host.encode("ascii", "backslashreplace").decode("ascii")


ADDRESS_LIKE = re.compile(r"^(?:https?://|www\.)\S+$|^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?$", re.I)


def link_label(url, label_html, label_text):
    """What a link to `url` shows: its own text, unless that text is itself an address of another host
    (the look-alike trick), when the real address is shown; and the host in ASCII after it when the
    host is not plain ASCII or is already a punycode name."""
    host = host_shown(url)
    said = show(label_text).strip()
    if ADDRESS_LIKE.match(said):
        claimed = host_shown(said if "://" in said else "https://" + said)
        if claimed.lower() != host.lower():
            label_html = esc(url)
    try:
        raw = urllib.parse.urlsplit(url).hostname or ""
    except ValueError:
        raw = ""
    if host and (not raw.isascii() or "xn--" in host.lower()):
        label_html += f" <small>[{esc(host)}]</small>"
    return label_html


# ---- Markdown (Mattermost's) as HTML ----

# A small table of the shortcodes most used; others show as written. The system's emoji font draws them.
EMOJI = {
    "smile": "\U0001F604", "smiley": "\U0001F603", "grinning": "\U0001F600", "grin": "\U0001F601", "joy": "\U0001F602",
    "laughing": "\U0001F606", "wink": "\U0001F609", "blush": "\U0001F60A", "slightly_smiling_face": "\U0001F642",
    "upside_down_face": "\U0001F643", "heart_eyes": "\U0001F60D", "thinking_face": "\U0001F914", "thinking": "\U0001F914",
    "neutral_face": "\U0001F610", "confused": "\U0001F615", "worried": "\U0001F61F", "cry": "\U0001F622", "sob": "\U0001F62D",
    "angry": "\U0001F620", "rage": "\U0001F621", "scream": "\U0001F631", "sweat_smile": "\U0001F605", "sunglasses": "\U0001F60E",
    "stuck_out_tongue": "\U0001F61B", "rolling_eyes": "\U0001F644", "sleeping": "\U0001F634", "mask": "\U0001F637",
    "innocent": "\U0001F607", "relieved": "\U0001F60C", "pensive": "\U0001F614", "flushed": "\U0001F633",
    "+1": "\U0001F44D", "thumbsup": "\U0001F44D", "-1": "\U0001F44E", "thumbsdown": "\U0001F44E", "ok_hand": "\U0001F44C",
    "clap": "\U0001F44F", "wave": "\U0001F44B", "pray": "\U0001F64F", "raised_hands": "\U0001F64C", "muscle": "\U0001F4AA",
    "point_up": "\u261D\uFE0F", "point_right": "\U0001F449", "eyes": "\U0001F440", "heart": "\u2764\uFE0F",
    "broken_heart": "\U0001F494", "fire": "\U0001F525", "star": "\u2B50", "sparkles": "\u2728", "tada": "\U0001F389",
    "rocket": "\U0001F680", "100": "\U0001F4AF", "white_check_mark": "\u2705", "heavy_check_mark": "\u2714\uFE0F",
    "x": "\u274C", "warning": "\u26A0\uFE0F", "question": "\u2753", "exclamation": "\u2757", "bulb": "\U0001F4A1",
    "coffee": "\u2615", "beer": "\U0001F37A", "pizza": "\U0001F355", "cake": "\U0001F370", "sun": "\u2600\uFE0F",
    "sunny": "\u2600\uFE0F", "cloud": "\u2601\uFE0F", "umbrella": "\u2614", "snowflake": "\u2744\uFE0F",
    "zap": "\u26A1", "bug": "\U0001F41B", "memo": "\U0001F4DD", "calendar": "\U0001F4C5", "email": "\U0001F4E7",
    "phone": "\U0001F4F1", "computer": "\U0001F4BB", "lock": "\U0001F512", "key": "\U0001F511", "bell": "\U0001F514",
    "hourglass": "\u231B", "watch": "\u231A", "link": "\U0001F517", "pushpin": "\U0001F4CC", "paperclip": "\U0001F4CE",
    "see_no_evil": "\U0001F648", "dog": "\U0001F436", "cat": "\U0001F431", "penguin": "\U0001F427", "rainbow": "\U0001F308",
    "checkered_flag": "\U0001F3C1", "trophy": "\U0001F3C6", "gift": "\U0001F381", "money_with_wings": "\U0001F4B8",
    "shrug": "\U0001F937", "facepalm": "\U0001F926", "slightly_frowning_face": "\U0001F641", "hugs": "\U0001F917",
    "partying_face": "\U0001F973", "skull": "\U0001F480", "poop": "\U0001F4A9", "construction": "\U0001F6A7",
}
# The reactions offered on a post's menu, in order (the rest are typed).
COMMON_REACTIONS = ("+1", "smile", "heart", "tada", "eyes", "white_check_mark", "-1")
EMOJI_NAME = re.compile(r"[a-z0-9_+-]{1,64}")


def emoji(name):
    """A shortcode's picture as text (":name:" where the table has none)."""
    return EMOJI.get(name, f":{name}:")


BARE = re.compile(r"(?:https?://|www\.)[^\s<>\"'`]+", re.I)
MENTION = re.compile(r"[@~]([a-z0-9][a-z0-9._-]{0,63})", re.I)
SHORTCODE = re.compile(r":([a-z0-9_+-]{1,64}):")
AUTOLINK = re.compile(r"<((?:https?|mailto):[^>\s]{1,2048})>", re.I)
PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"


class _Inline:
    """One run of inline Markdown made HTML. Linear in its length: each delimiter that has no closer
    ahead is remembered, so a run of thousands of them is not searched again for each."""

    def __init__(self, link, me):
        self.link, self.me = link, (me or "").lower()

    def render(self, text, depth=0, links=True):
        out, plain = [], []
        missing = set()
        i, n = 0, len(text)

        def flush():
            if plain:
                out.append(esc("".join(plain)))
                plain.clear()

        def put(markup):
            flush()
            out.append(markup)

        while i < n:
            c = text[i]
            before = text[i - 1] if i else " "
            if c == "\\" and i + 1 < n and text[i + 1] in PUNCTUATION:
                plain.append(text[i + 1])
                i += 2
                continue
            if c == "`":
                k = 1
                while i + k < n and text[i + k] == "`" and k < 3:
                    k += 1
                fence = "`" * k
                end = -1 if fence in missing else text.find(fence, i + k)
                if end < 0:
                    missing.add(fence)
                elif end > i + k:
                    put(f"<code>{esc(text[i + k:end].strip(' ') or text[i + k:end])}</code>")
                    i = end + k
                    continue
                plain.append(fence)
                i += k
                continue
            if links and c in "[!" and (c == "[" or text.startswith("![", i)):
                got = self.bracket(text, i + (1 if c == "!" else 0), depth)
                if got:
                    markup, i = got[0](c == "!"), got[1]
                    put(markup)
                    continue
            if links and c == "<":
                m = AUTOLINK.match(text, i)
                if m:
                    put(self.make_link(m.group(1), esc(m.group(1)), m.group(1)))
                    i = m.end()
                    continue
            if links and c in "hHwW" and not before.isalnum():
                m = BARE.match(text, i)
                if m:
                    url = m.group(0)
                    # (A sentence's full stop or a closing bracket is not part of the address.)
                    while url and url[-1] in ".,;:!?'\")]}*_~":
                        if url[-1] == ")" and url.count("(") >= url.count(")"):
                            break
                        url = url[:-1]
                    if len(url) > 7:
                        put(self.make_link(url, esc(url), url))
                        i += len(url)
                        continue
            if c in "*_~":
                got = self.emphasis(text, i, depth, missing, links)
                if got:
                    put(got[0])
                    i = got[1]
                    continue
            if c in "@~" and not before.isalnum() and not text.startswith("~~", i):
                m = MENTION.match(text, i)
                if m:
                    name = m.group(1).rstrip(".-_")
                    word = c + name
                    put(f"<mark>{esc(word)}</mark>" if c == "@" and name.lower() in (self.me, "all", "channel", "here") and self.me
                        else f"<b>{esc(word)}</b>")
                    i += len(word)
                    continue
            if c == ":":
                m = SHORTCODE.match(text, i)
                if m and m.group(1) in EMOJI:
                    put(esc(EMOJI[m.group(1)]))
                    i = m.end()
                    continue
            plain.append(c)
            i += 1
        flush()
        return "".join(out)

    def bracket(self, text, i, depth):
        """[label](address) at text[i]: (a maker given whether it was a picture, the index after), or None."""
        close = text.find("]", i + 1, i + 502)
        if close < 0 or not text.startswith("(", close + 1):
            return None
        # (The address's own brackets balance, as in https://example.org/a_(b).)
        end, depth_ = -1, 0
        for at in range(close + 2, min(len(text), close + 2 + LINK_MOST + 310)):
            ch = text[at]
            if ch == "(":
                depth_ += 1
            elif ch == ")":
                if not depth_:
                    end = at
                    break
                depth_ -= 1
            elif ch == "\n":
                break
        if end < 0:
            return None
        inside = text[close + 2:end].strip()
        target = inside.split(None, 1)[0] if inside else ""
        label_text = text[i + 1:close]

        def make(picture):
            if picture:
                # (A picture somewhere else is never fetched: it is a link, named as a picture.)
                words = f"[picture: {label_text.strip()}]" if label_text.strip() else "[picture]"
                return self.make_link(target, esc(words), words)
            return self.make_link(target, self.render(label_text, depth + 1, links=False), label_text)
        return make, end + 1

    def make_link(self, target, label_html, label_text):
        url = safe_url(target)
        if url is None:
            return label_html
        return self.link(url, link_label(url, label_html, label_text))

    def emphasis(self, text, i, depth, missing, links):
        """Bold (** or __), italic (* or _) or struck through (~~) at text[i]: (markup, index after), or None."""
        c = text[i]
        delim = text[i:i + 2] if text.startswith(c * 2, i) else c
        if c == "~" and delim != "~~":
            return None
        start = i + len(delim)
        if start >= len(text) or text[start].isspace() or delim in missing or depth >= DEPTH_MOST:
            return None
        if c == "_" and i and text[i - 1].isalnum():
            return None
        end = text.find(delim, start + 1 if len(delim) == 1 else start)
        while end > 0 and len(delim) == 1 and text.startswith(delim * 2, end):
            end = text.find(delim, end + 2)
        if end < 0:
            missing.add(delim)
            return None
        inner = text[start:end]
        if not inner or inner[-1].isspace():
            return None
        if c == "_" and end + len(delim) < len(text) and text[end + len(delim)].isalnum():
            return None
        tag = {"**": "strong", "__": "strong", "~~": "del"}.get(delim, "em")
        return f"<{tag}>{self.render(inner, depth + 1, links)}</{tag}>", end + len(delim)


LIST_ITEM = re.compile(r"^( {0,12})([-*+]|\d{1,9}[.)])(?:\s+|$)(.*)$")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
RULE = re.compile(r"^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$")


def render(text, link, me="", depth=0):
    """A post's Markdown as HTML. Every run of text is escaped as it goes and the tags are made here;
    nothing of the post passes through as HTML. `link(url, label_html)` gives a link's HTML for an
    address already checked (http: or https:); `me` is the reader's user name, whose mentions are marked."""
    inline = _Inline(link, me)
    lines = show(text)[:POST_MOST].replace("\r\n", "\n").split("\n")[:LINES_MOST]
    out, para = [], []

    def flush():
        if para:
            out.append("<p>" + "<br>".join(inline.render(line.strip()) for line in para) + "</p>")
            para.clear()

    i = 0
    while i < len(lines):
        line = lines[i]
        s = line.strip()
        if s.startswith("```") or s.startswith("~~~"):
            flush()
            fence, body = s[:3], []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith(fence):
                body.append(lines[i])
                i += 1
            out.append(f"<pre><code>{esc(chr(10).join(body))}</code></pre>")
            i += 1
            continue
        if not s:
            flush()
            i += 1
            continue
        m = HEADING.match(s)
        if m:
            flush()
            level = min(6, len(m.group(1)) + 2)
            out.append(f"<h{level}>{inline.render(m.group(2))}</h{level}>")
            i += 1
            continue
        if s.startswith(">"):
            flush()
            quoted = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                q = lines[i].strip()[1:]
                quoted.append(q[1:] if q.startswith(" ") else q)
                i += 1
            if depth + 1 >= DEPTH_MOST:
                out.append("<blockquote><p>" + "<br>".join(inline.render(q) for q in quoted) + "</p></blockquote>")
            else:
                out.append(f"<blockquote>{render(chr(10).join(quoted), link, me, depth + 1)}</blockquote>")
            continue
        if s.startswith("|"):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(lines[i].strip())
                i += 1
            out.append(f"<pre>{esc(chr(10).join(rows[:200]))}</pre>")
            continue
        if RULE.match(s) and not para:
            out.append("<hr>")
            i += 1
            continue
        m = LIST_ITEM.match(line)
        if m and (m.group(3).strip() or not para):
            flush()
            ordered = m.group(2)[0].isdigit()
            indent = len(m.group(1))
            items = []
            while i < len(lines):
                m2 = LIST_ITEM.match(lines[i])
                if m2 and len(m2.group(1)) <= indent + 1 and m2.group(2)[0].isdigit() == ordered:
                    items.append([m2.group(3)])
                elif items and lines[i].strip() and lines[i][:1].isspace():
                    items[-1].append(lines[i][min(indent + 2, len(lines[i]) - len(lines[i].lstrip())):])
                else:
                    break
                i += 1
            parts = []
            for item in items:
                if len(item) == 1 or depth + 1 >= DEPTH_MOST:
                    parts.append("<li>" + "<br>".join(inline.render(x.strip()) for x in item) + "</li>")
                else:
                    inner = render(chr(10).join(item), link, me, depth + 1)
                    if inner.startswith("<p>") and inner.count("<p>") == 1:
                        inner = inner[3:].replace("</p>", "", 1)
                    parts.append(f"<li>{inner}</li>")
            tag = "ol" if ordered else "ul"
            out.append(f"<{tag}>{''.join(parts)}</{tag}>")
            continue
        if (line.startswith("    ") or line.startswith("\t")) and not para:
            body = []
            while i < len(lines) and (lines[i].startswith("    ") or lines[i].startswith("\t") or not lines[i].strip()):
                body.append(lines[i][4:] if lines[i].startswith("    ") else lines[i][1:])
                i += 1
            out.append(f"<pre><code>{esc(chr(10).join(body).rstrip())}</code></pre>")
            continue
        para.append(line)
        i += 1
    flush()
    return "".join(out)


def plain(text, most=300):
    """A post's text with its Markdown marks left in, on one line: for a notification or a title."""
    return one_line(text, most)


# ---- Pictures and files ----

def picture_url(data, most=PICTURE_MOST):
    """Bytes the program fetched as a data: URL, by what their first bytes say they are (PNG, JPEG, GIF
    or WebP, never SVG or anything else whatever the server called them); None if they are none of
    those or too large."""
    if not data or len(data) > most:
        return None
    head = bytes(data[:16])
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        kind = "png"
    elif head.startswith(b"\xff\xd8\xff"):
        kind = "jpeg"
    elif head.startswith(b"GIF87a") or head.startswith(b"GIF89a"):
        kind = "gif"
    elif head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        kind = "webp"
    else:
        return None
    return f"data:image/{kind};base64," + base64.b64encode(bytes(data)).decode()


def safe_name(name):
    """A file's name as a file name here: no directories, no control characters, nothing hidden, not empty."""
    name = re.sub(r"[/\\\x00-\x1f\x7f]", "_", show(name)).strip().lstrip(".").strip() or "attachment"
    return name[:120]


def size(n):
    n = int(n or 0)
    return f"{n} bytes" if n < 1024 else f"{n / 1024:.0f} KB" if n < 1 << 20 else f"{n / (1 << 20):.1f} MB"


def when(ms, full=False):
    """A server's time (milliseconds since the epoch) here: the time today, else the date too."""
    try:
        t = time.localtime(int(ms) / 1000)
    except (ValueError, TypeError, OverflowError, OSError):
        return ""
    if full:
        return time.strftime("%a %d %b %Y %H:%M", t)
    return time.strftime("%H:%M", t) if t[:3] == time.localtime()[:3] else time.strftime("%d %b %H:%M", t)


def day(ms):
    try:
        return time.strftime("%A %d %B %Y", time.localtime(int(ms) / 1000))
    except (ValueError, TypeError, OverflowError, OSError):
        return ""


# ---- The model every protocol fills ----

class User:
    def __init__(self, uid, name, full=""):
        self.id, self.name, self.full = uid, show(name).strip() or "someone", show(full).strip()

    def shown(self):
        return self.name


class File:
    def __init__(self, fid, name, size_, mime="", picture=False):
        self.id, self.name, self.size, self.mime, self.picture = fid, show(name), int(size_ or 0), show(mime), bool(picture)


class Post:
    def __init__(self, pid, channel, user, text, at, edited=0, root="", replies=0, files=(), reactions=None, kind="", deleted=False):
        self.id, self.channel, self.user, self.text, self.at = pid, channel, user, text or "", int(at or 0)
        self.edited, self.root, self.replies, self.kind, self.deleted = int(edited or 0), root or "", int(replies or 0), kind or "", deleted
        self.files = list(files)
        # {emoji name: [user ids]}
        self.reactions = dict(reactions or {})


class Channel:
    """One channel, group or direct conversation, and what has been read of it here."""

    def __init__(self, cid, team, kind, name, handle="", other=""):
        self.id, self.team, self.kind, self.name, self.handle, self.other = cid, team, kind, show(name), show(handle), other
        self.unread, self.mentions, self.viewed = 0, 0, 0
        self.posts, self.order = {}, []
        self.loaded, self.older = False, True
        self.typing = {}

    def add(self, post):
        """Puts a post in its place (by time), or brings one already here up to date. Whether it was new."""
        new = post.id not in self.posts
        self.posts[post.id] = post
        if new:
            at = len(self.order)
            while at and self.posts[self.order[at - 1]].at > post.at:
                at -= 1
            self.order.insert(at, post.id)
        return new

    def remove(self, pid):
        if self.posts.pop(pid, None) is not None:
            self.order.remove(pid)

    def last(self):
        return self.posts[self.order[-1]] if self.order else None

    def first(self):
        return self.posts[self.order[0]] if self.order else None


class Event:
    """Something a server said happened, in the model's terms. kind is one of "hello", "post", "edited",
    "deleted", "reaction", "unreaction", "typing", "viewed", "channel", "reply" (an answer to something
    the client sent: `ok`, `text`), "other"."""

    def __init__(self, kind, channel="", post=None, user="", emoji_name="", mentions=(), ok=True, text="", seq=0):
        self.kind, self.channel, self.post, self.user, self.emoji = kind, channel, post, user, emoji_name
        self.mentions, self.ok, self.text, self.seq = list(mentions), ok, text, seq


# ---- Reaching a server ----

def read_most(r, n):
    """At most n bytes of a response, reading until it ends (one read may give only part)."""
    parts, got = [], 0
    while got < n:
        part = r.read(n - got)
        if not part:
            break
        parts.append(part)
        got += len(part)
    return b"".join(parts)


class Http:
    """How requests reach one server. "browser": the browser's fetch, through the Net module, which
    a server answers only if it allows this site's address (CORS); "relay": Python's own HTTP and TLS
    over the relay (the ossys-netd helper, or the site's relay), which any server answers."""

    def __init__(self, base, route):
        self.base, self.route = base.rstrip("/"), route
        parts = urllib.parse.urlsplit(self.base)
        self.secure, self.host, self.port = parts.scheme == "https", parts.hostname or "", parts.port
        self._conn = None
        self._lock = threading.Lock()

    def request(self, method, path, headers=None, body=b"", timeout=60, most=None):
        """(status, headers with lower-case names, body). Unreachable if it did not get there."""
        if isinstance(body, str):
            body = body.encode()
        headers = dict(headers or {})
        if self.route == "browser":
            try:
                r = net.http_request(method, self.base + path, headers, body, timeout)
                data = r.read() if most is None else read_most(r, most + 1)
            except OSError as e:
                raise Unreachable(show(e)) from None
            return r.status, {k.lower(): v for k, v in r.headers.items()}, data
        headers.setdefault("User-Agent", USER_AGENT)
        headers.setdefault("Host", self.host + (f":{self.port}" if self.port else ""))
        with self._lock:
            for attempt in range(2):
                try:
                    if self._conn is None:
                        cls = http.client.HTTPSConnection if self.secure else http.client.HTTPConnection
                        extra = {"context": ssl.create_default_context()} if self.secure else {}
                        self._conn = cls(self.host, self.port, timeout=timeout, **extra)
                    self._conn.timeout = timeout
                    self._conn.request(method, path, body=body or None, headers=headers)
                    r = self._conn.getresponse()
                    data = r.read() if most is None else r.read(most + 1)
                    if most is not None:
                        # (The rest is not wanted: the connection cannot be used again.)
                        self.close()
                    return r.status, {k.lower(): v for k, v in r.getheaders()}, data
                except (OSError, http.client.HTTPException) as e:
                    self.close()
                    # (A kept connection the server has since closed: once more on a new one.)
                    if attempt or isinstance(e, (TimeoutError, ssl.SSLError, ConnectionRefusedError)):
                        raise Unreachable(show(e) or type(e).__name__) from None

    def close(self):
        if self._conn is not None:
            try:
                self._conn.close()
            except OSError:
                pass
            self._conn = None


def site_origin():
    """This OSSys's own address, as a server's administrator would allow it ("" outside a browser)."""
    try:
        uri = net.redirect_uri()
    except OSError:
        return ""
    parts = urllib.parse.urlsplit(uri or "")
    return f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else ""


def check_server(address):
    """What was typed as a server's address, made whole ("chat.example.org" is https://chat.example.org),
    or ChatError saying what is wrong with it."""
    a = show(address).strip().rstrip("/")
    if not a:
        raise ChatError("Give the server's address, such as chat.example.org.")
    if "://" not in a:
        a = "https://" + a
    try:
        p = urllib.parse.urlsplit(a)
        port = p.port
    except ValueError:
        raise ChatError(f"'{one_line(address, 80)}' is not a server's address.") from None
    if p.scheme not in ("http", "https") or not p.hostname or p.username or p.password or p.query or p.fragment:
        raise ChatError(f"'{one_line(address, 80)}' is not a server's address (write it as https://chat.example.org).")
    path = p.path.rstrip("/")
    if path.endswith("/api/v4"):
        path = path[:-7]
    return f"{p.scheme}://{p.hostname}{f':{port}' if port else ''}{path}"


class Route:
    """The way chosen to a server, and the sentence that says why (for the status line)."""

    def __init__(self, http_, note):
        self.http, self.note = http_, note


def choose_route(base, probe, want="automatic", origin=""):
    """Finds how `base` can be reached: the browser first (a server that allows this site's address),
    then the relay. `probe(http)` asks the server something any server of its kind answers (Unreachable
    if it is not reached; ChatError if it answered as no such server would). `want`: "automatic",
    "browser" or "relay". A Route, or ChatError saying plainly what to do."""
    host = urllib.parse.urlsplit(base).hostname or base
    origin = origin or site_origin() or "this OSSys's address"
    tried_browser = why_browser = why_relay = None
    if want in ("automatic", "browser"):
        h = Http(base, "browser")
        try:
            probe(h)
            return Route(h, f"Connected to {host} by the browser.")
        except Unreachable as e:
            tried_browser, why_browser = True, str(e)
    if want in ("automatic", "relay"):
        h = Http(base, "relay")
        try:
            probe(h)
            if tried_browser:
                return Route(h, f"{host} does not allow OSSys's address ({origin}): going through the network helper.")
            return Route(h, f"Connected to {host} through the network helper.")
        except Unreachable as e:
            h.close()
            why_relay = str(e)
    secure = base.startswith("https:")
    lines = [f"Chat could not reach {host}."]
    if tried_browser:
        lines.append(f"From the browser: either there is no such server, or its administrator has not allowed OSSys's address "
                     f"({origin}). A Mattermost server answers a web page of another site only if its setting AllowCorsFrom "
                     f"(System Console > Web Server > Allow Cross-origin Requests from) names that site; for signing in with a "
                     f"password it must also list Token in CorsExposedHeaders.")
        if not secure:
            lines.append("Its address is http:, which a page served over https: may not use at all.")
    if why_relay is not None:
        if "helper" in why_relay or "unreachable" in why_relay.lower() or "network-down" in why_relay:
            lines.append("Through the network helper: there is none running (start ossys-netd on your computer, see "
                         "Configure > Network). Through it any server can be reached, whatever its settings.")
        else:
            lines.append(f"Through the network helper: {one_line(why_relay, 200)}.")
    elif want == "browser":
        lines.append("Connection is set to Browser only: choose Automatic to try the network helper too.")
    return_error = ChatError(" ".join(lines))
    return_error.browser, return_error.relay = why_browser, why_relay
    raise return_error


# ---- A server's events, read by a thread of their own ----

class Events:
    """Reads a server's event stream (a WebSocket) on a thread of its own, opening it again after it is
    lost (1 s, doubling to 30 s), and keeps what came for the program to take: ("open",), ("text", str),
    ("lost", why, seconds before the next try), ("failed", why). `connect()` opens and authenticates it
    (a WebSocket); `wake()` is called when something waits where nothing did."""

    def __init__(self, connect, wake=None):
        self.connect, self.wake = connect, wake
        self.items = collections.deque()
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.ws = None
        self.thread = threading.Thread(target=self._run, name="chat-events", daemon=True)

    def start(self):
        self.thread.start()
        return self

    def _put(self, item):
        with self.lock:
            was_empty = not self.items
            self.items.append(item)
        if was_empty and self.wake:
            try:
                self.wake()
            except Exception:  # (waking is a courtesy: the program also looks when it next can)
                pass

    def take(self):
        with self.lock:
            got = list(self.items)
            self.items.clear()
        return got

    def _run(self):
        pause = RETRY_FIRST
        while not self.stopping.is_set():
            why = ""
            try:
                ws = self.connect()
            except Exception as e:  # (any failure to open is said, and tried again)
                ws, why = None, show(e) or type(e).__name__
            if ws is not None:
                self.ws = ws
                if self.stopping.is_set():
                    break
                self._put(("open",))
                pause = RETRY_FIRST
                try:
                    while True:
                        message = ws.recv()
                        if message is None:
                            break
                        if isinstance(message, str):
                            self._put(("text", message))
                    why = f"closed ({ws.close_code})"
                except Exception as e:  # (a lost connection is said, and opened again)
                    why = show(e) or type(e).__name__
                finally:
                    self.ws = None
                    try:
                        ws.shut()
                    except Exception:  # (it is gone either way)
                        pass
            if self.stopping.is_set():
                break
            self._put(("lost", why, pause))
            self.stopping.wait(pause)
            pause = min(pause * 2, RETRY_MOST)

    def send(self, text):
        """Sends a message on the stream if it is open (False if not)."""
        ws = self.ws
        if ws is None:
            return False
        try:
            ws.send(text, timeout=5)
            return True
        except Exception:  # (not open after all: what was sent is dropped, as typing notices may be)
            return False

    def stop(self):
        self.stopping.set()
        ws = self.ws
        if ws is not None:
            try:
                ws.close()
            except Exception:  # (already closing)
                pass


def decode_json(data):
    """JSON from a server, or ChatError (never the raw answer, which may be long or hostile)."""
    try:
        return json.loads(data or b"null")
    except (ValueError, UnicodeDecodeError):
        raise ChatError("The server's answer was not what Chat expected.") from None
