"""Angus's library: the conversation with a language model, its history, and its text made fit to show (ADR 0170).

What is here knows nothing of windows (!RunImage.py) and nothing of the key: the Net module keeps it and makes the
requests (ossys:model/asker, granted to this application alone). Configure's Angus section uses `explain`, too.

  esc, render     a model's text as HTML: the only way it reaches a document
  History         the conversations: /home/.local/share/angus, one file each, a line of JSON for each message
  Used            the tokens used today, as the provider counts them
  Provider        a model asked through the Net module: OpenAI's format and Anthropic's, both streamed
  Inside          the model inside OSSys (/usr/bin/llama-talk), held in memory between questions
  converse        one question to its answer: tried again where that may help, a long conversation cut

A conversation is a list of messages, {"role": "user" | "assistant", "text", "at", ...}. No tools are offered to a model
and nothing it writes is acted on: in `converse` is the place where a later version's tools will go.
"""

import html
import json
import os
import re
import secrets
import subprocess
import threading
import time
import unicodedata
import urllib.parse

HOME = "/home/.local/share/angus"
NAMES = {"openai": "OpenAI", "anthropic": "Anthropic", "openrouter": "OpenRouter", "compatible": "the server", "inside": "the model inside OSSys"}
SYSTEM = ("You are Angus, the assistant of OSSys, an operating system that runs in a web browser. This is a conversation and nothing more: "
          "you cannot see the user's files, windows or settings, you cannot run commands, open programs, look anything up or change "
          "anything, and you must never say or suggest that you did or will. When asked to do such a thing, say that you cannot, and "
          "explain how the user can do it. Answer plainly and briefly, in the user's language, and say so when you are not sure.")
SENT_MOST = 60_000      # characters of a conversation sent at once, about 15,000 tokens: older messages are left out
ANSWER_MOST = 16_000    # tokens an answer may have, where the provider is told
WAITS = (1, 3, 8)       # seconds before each new try
WAIT_MOST = 30          # the longest a server's Retry-After is obeyed for


class Failure(Exception):
    """Why there is no answer, in words for the user. `again`: worth another try by itself; `long`: the conversation is too
    long for the model; `setup`: Configure is the place to put it right."""

    def __init__(self, words, again=False, long=False, setup=False, wait=0):
        super().__init__(words)
        self.again, self.long, self.setup, self.wait = again, long, setup, wait


class Stopped(Exception):
    """The user pressed Stop."""


# ---- Text from outside ----

def show(s, most=200_000):
    """Text without what could disturb the page it is shown in: control characters but line ends and tabs, and those that turn the writing's direction."""
    s = str(s)[:most].replace("\r\n", "\n")
    return "".join(c for c in s if c in "\n\t" or (unicodedata.category(c) not in ("Cc", "Cs") and c not in "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"))


def esc(s):
    """A model's text, or a server's, as HTML."""
    return html.escape(show(s), quote=True)


def one_line(s, most=60):
    s = " ".join(show(s).split())
    return s if len(s) <= most else s[:most - 1] + "\u2026"


def safe_url(url):
    """(address, host) of a link that may be offered: http: or https:, no name or password in it. None for any other."""
    if len(url) > 2000 or re.search(r"[\s\\<>\"]", url):
        return None
    try:
        u = urllib.parse.urlsplit(url)
        # (A host with letters outside plain English is shown as it is asked for, xn--..., since some look alike.)
        return (url, u.hostname.encode("idna").decode()) if u.scheme in ("http", "https") and u.hostname and "@" not in u.netloc else None
    except (ValueError, UnicodeError):
        return None


INLINE = re.compile(r"(?P<tick>`+)(?P<code>.+?)(?P=tick)"
                    r"|(?P<picture>!?)\[(?P<label>[^\[\]]+)\]\((?P<to>[^()\s]+(?:\([^()\s]*\)[^()\s]*)?)[^()]*\)"
                    r"|(?P<bare>https?://[^\s<>\"'`]+[^\s<>\"'`.,;:!?)\]*_])"
                    r"|\*\*(?=\S)(?P<bold>.+?)(?<=\S)\*\*"
                    r"|(?<![\w*])\*(?=\S)(?P<slant>[^*]+?)(?<=\S)\*(?![\w*])")
LINE_MOST = 4000


def inline(s, link, depth=0):
    """A line's marks (code, bold, italic, links). `link(address, label)` gives a link's HTML, its label already HTML."""
    if depth > 4 or len(s) > LINE_MOST:
        return esc(s)
    out, at = [], 0
    for m in INLINE.finditer(s):
        out.append(esc(s[at:m.start()]))
        at = m.end()
        if m["code"] is not None:
            out.append(f"<code>{esc(m['code'].strip() or m['code'])}</code>")
        elif m["label"] is not None or m["bare"]:
            found = safe_url(m["to"] or m["bare"])
            label = esc(m["bare"]) if m["bare"] else inline(m["label"], lambda _u, text: text, depth + 1)
            # (A picture is never fetched: it is a link to it. Where a link goes is always to be read.)
            label = f"picture: {label}" if m["picture"] else label
            out.append(link(found[0], label) + ("" if m["bare"] or found[1] in show(m["label"]) else f" <small>({esc(found[1])})</small>") if found else label)
        elif m["bold"] is not None:
            out.append(f"<strong>{inline(m['bold'], link, depth + 1)}</strong>")
        else:
            out.append(f"<em>{inline(m['slant'], link, depth + 1)}</em>")
    return "".join(out) + esc(s[at:])


def cells(row):
    return [c.strip() for c in row.strip().strip("|").split("|")]


def render(text, link, depth=0):
    """A model's Markdown as HTML. Every run of text goes through `esc` and every tag is made here."""
    lines, out, para, i = show(text).split("\n"), [], [], 0

    def flush():
        if para:
            out.append("<p>" + "<br>".join(inline(p.strip(), link) for p in para) + "</p>")
            para.clear()

    while i < len(lines):
        s = lines[i].strip()
        if fence := re.match(r"(```+|~~~+)", s):
            flush()
            body, i = [], i + 1
            while i < len(lines) and not lines[i].strip().startswith(fence[1]):
                body.append(lines[i])
                i += 1
            out.append(f"<pre><code>{esc(chr(10).join(body))}</code></pre>")
        elif not s:
            flush()
        elif m := re.match(r"(#{1,6})\s+(.*?)\s*#*$", s):
            flush()
            n = min(6, len(m[1]) + 3)
            out.append(f"<h{n}>{inline(m[2], link)}</h{n}>")
        elif re.fullmatch(r"(?:[-*_]\s*){3,}", s):
            flush()
            out.append("<hr>")
        elif s.startswith(">") and depth < 4:
            flush()
            body = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                body.append(re.sub(r"^\s*> ?", "", lines[i]))
                i += 1
            out.append(f"<blockquote>{render(chr(10).join(body), link, depth + 1)}</blockquote>")
            continue
        elif s.startswith("|") and i + 1 < len(lines) and re.fullmatch(r"\|?[\s:|-]*-[\s:|-]*", lines[i + 1].strip()):
            flush()
            rows, i = [cells(s)], i + 2
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(cells(lines[i]))
                i += 1
            out.append("<table>" + "".join("<tr>" + "".join(f"<{t}>{inline(c, link)}</{t}>" for c in row[:30]) + "</tr>"
                                           for row, t in zip(rows, ["th"] + ["td"] * len(rows))) + "</table>")
            continue
        elif LIST.match(lines[i]):
            flush()
            i = listed(lines, i, link, out)
            continue
        else:
            para.append(lines[i])
        i += 1
    flush()
    return "".join(out)


LIST = re.compile(r"^(\s{0,12})(?:[-*+]|(\d{1,9})[.)])\s+(.*)$")


def listed(lines, i, link, out):
    """The list that begins at lines[i], added to `out`; the index after it. Deeper items make lists within."""
    open_ = []   # (indent, tag) of each list begun
    while i < len(lines) and (m := LIST.match(lines[i])):
        indent, tag = len(m[1].expandtabs(4)), "ol" if m[2] else "ul"
        while len(open_) > 1 and indent < open_[-1][0]:
            out.append(f"</li></{open_.pop()[1]}>")
        if len(open_) == 1 and indent <= open_[0][0] and tag != open_[0][1]:
            break
        if not open_ or (indent > open_[-1][0] + 1 and len(open_) < 6):
            start = f' start="{int(m[2])}"' if m[2] and int(m[2]) != 1 else ""
            out.append(f"<{tag}{start}><li>")
            open_.append((indent, tag))
        else:
            out.append("</li><li>")
        out.append(inline(m[3], link))
        i += 1
        # (A line indented under an item goes on with it; one blank line between items does not end the list.)
        while i < len(lines) and lines[i].startswith("  ") and lines[i].strip() and not LIST.match(lines[i]) and not lines[i].strip().startswith(("```", "~~~")):
            out.append("<br>" + inline(lines[i].strip(), link))
            i += 1
        if i + 1 < len(lines) and not lines[i].strip() and LIST.match(lines[i + 1]):
            i += 1
    while open_:
        out.append(f"</li></{open_.pop()[1]}>")
    return i


# ---- The history ----

class Talk:
    """One conversation: `messages`, and the file they are written to as each is said (made with the first)."""

    def __init__(self, history, name, title="", messages=(), at=0):
        self.history, self.name, self.title, self.messages, self.at = history, name, title, list(messages), at

    def add(self, role, text, **more):
        m = {"role": role, "text": text, "at": int(time.time()), **more}
        if not self.messages and not self.title:
            self.title = one_line(text) or "Conversation"
            self.history.write(self.name, {"title": self.title, "at": m["at"]})
        self.history.write(self.name, m)
        self.messages.append(m)
        self.at = m["at"]
        return m

    def rename(self, title):
        self.title = one_line(title, 80) or self.title
        self.history.write(self.name, {"title": self.title, "at": int(time.time())})


class History:
    """The conversations kept in `where` (0700, its files 0600). A line that cannot be read, as a crash may leave, is passed over."""

    def __init__(self, where=HOME):
        self.where = where

    def path(self, name):
        if not re.fullmatch(r"[0-9]{8}-[0-9]{6}-[0-9a-f]{8}", name):
            raise ValueError(name)
        return os.path.join(self.where, name + ".jsonl")

    def write(self, name, line):
        folder(self.where)
        fd = os.open(self.path(name), os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        with open(fd, "r+b") as f:
            end = f.seek(0, os.SEEK_END)
            torn = end and (f.seek(end - 1), f.read(1))[1] != b"\n"
            f.write((b"\n" if torn else b"") + json.dumps(line, ensure_ascii=False).encode("utf-8", "replace") + b"\n")

    def new(self):
        return Talk(self, time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(4))

    def open(self, name):
        title, messages, at = "", [], 0
        with open(self.path(name), encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    m = json.loads(line)
                    at = int(m.get("at") or at)
                    if m.get("role") in ("user", "assistant") and isinstance(m.get("text"), str):
                        messages.append(m)
                    elif isinstance(m.get("title"), str):
                        title = m["title"]
                except (ValueError, TypeError, AttributeError):
                    continue
        return Talk(self, name, title or "Conversation", messages, at)

    def all(self):
        """Every conversation, the latest first."""
        found = []
        try:
            names = os.listdir(self.where)
        except OSError:
            return found
        for n in names:
            try:
                if n.endswith(".jsonl"):
                    found.append(self.open(n[:-6]))
            except (OSError, ValueError):
                continue
        return sorted(found, key=lambda t: (t.at, t.name), reverse=True)

    def delete(self, name):
        os.unlink(self.path(name))


def folder(where):
    """Makes the directory, for its owner alone."""
    if not os.path.isdir(where):
        os.makedirs(os.path.dirname(where), exist_ok=True)
        os.mkdir(where, 0o700)
    elif os.stat(where).st_mode & 0o077:
        os.chmod(where, 0o700)


class Used:
    """The tokens used today (the computer's day), as the provider counted them, in `used.json` beside the conversations."""

    def __init__(self, where=HOME):
        self.where, self.path = where, os.path.join(where, "used.json")

    def today(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                said = json.load(f)
            return max(0, int(said["tokens"])) if said["day"] == time.strftime("%Y-%m-%d") else 0
        except (OSError, ValueError, KeyError, TypeError):
            return 0

    def add(self, tokens):
        total = self.today() + max(0, int(tokens))
        folder(self.where)
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with open(fd, "w", encoding="utf-8") as f:
            json.dump({"day": time.strftime("%Y-%m-%d"), "tokens": total}, f)


# ---- What went wrong, in plain words ----

SETUP = "Configure \u25b8 Angus"
NO_CREDIT = {"insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
             "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded", "billing_error", "enforced_spend_limit_reached"}
# (An error inside a stream that has begun names its kind, not a status.)
KINDS = {"overloaded_error": 529, "rate_limit_error": 429, "api_error": 500, "server_error": 500, "timeout_error": 504, "authentication_error": 401,
         "service_unavailable_error": 503, "permission_error": 403, "not_found_error": 404, "request_too_large": 413}


def unasked(code, who):
    """The Failure for one of the asker's or keeper's own (ossys:model/types, `failure`)."""
    words = {
        "off": f"No model is set. Choose one in {SETUP}.",
        "no-key": f"There is no key for {who}. Give one in {SETUP}.",
        "unreadable": f"What this browser keeps of the key could not be read. Set it again in {SETUP}.",
        "unreachable": f"{who} could not be reached. Either there is no connection, or the address is wrong, or the server does not allow a web page to ask it.",
        "needs-helper": "A server on this computer or your own network is reached through the helper ossys-netd, which did not answer. "
                        "Start it on this computer, and give the token it prints in Configure \u25b8 Network.",
        "redirected": f"{who} sent the request on to another address. That is never followed, as the key is only for the address you gave. Check the address in {SETUP}.",
        "network-off": "Networking is off (Configure \u25b8 Network).",
        "too-large": "That is too much to send at once.",
        "timed-out": f"{who} did not answer in time.",
    }
    words = words.get(code, f"{who} could not be asked ({one_line(code)}).")
    return Failure(words[:1].upper() + words[1:], again=code in ("unreachable", "timed-out"), setup=code in ("off", "no-key", "unreadable", "redirected"))


def explain(status, body, who, model="", wait=0):
    """The Failure for a server's error: its status, and its body (bytes, or the JSON already read)."""
    try:
        said = body if isinstance(body, dict) else json.loads(body)
        e = said.get("error", said)
        e = e if isinstance(e, dict) else {"message": str(e)}
    except (ValueError, AttributeError):
        e = {}
    details = e.get("details") if isinstance(e.get("details"), dict) else {}
    codes = {str(x) for x in (e.get("type"), e.get("code"), details.get("error_code")) if x}
    words = str(e.get("message") or "")
    low = words.lower()
    who = who[:1].upper() + who[1:]
    if codes & NO_CREDIT or status == 402 or "credit balance" in low or "usage limits" in low:
        return Failure(f"{who} says there is no credit left, or that a spending limit set there was reached. Put that right on its website, then try again.")
    if "browser_not_allowed" in codes:
        return Failure(f"{who} does not take requests from a browser for this account (its organisation's settings say so), so it cannot be used from OSSys.", setup=True)
    if status == 401:
        return Failure(f"{who} did not accept the key. It may be mistyped, or no longer valid: give it again in {SETUP}.", setup=True)
    if "context_length_exceeded" in codes or status == 413 or (status == 400 and re.search(r"too long|context (length|window|size)|maximum context", low)):
        return Failure("That is too long for this model.", long=True)
    if status == 404 or "model_not_found" in codes:
        return Failure(f"{who} does not know the model '{one_line(model)}', or this account may not use it. Choose another in {SETUP}.", setup=True)
    if status == 403:
        return Failure(f"{who} refused: this key may not use this model, or the service is not offered where you are.", setup=True)
    if status == 429:
        return Failure(f"{who} has had too many requests from this account just now. Wait a minute and try again.", again=True, wait=wait)
    if status == 408 or status >= 500:
        return Failure(f"{who} is overloaded or in trouble just now (error {status}). Try again in a while.", again=True, wait=wait)
    return Failure(f"{who} answered with an error ({status})." + (f" It said: {one_line(words, 300)}" if words else ""))


# ---- Asking ----

def fit(messages, most):
    """The messages to send, [{"role", "content"}], the oldest left out where there are more than `most` characters, and how
    many were. The last is always there; the first is the user's; two of one side together are made one. (What a provider
    declined to answer is not sent again, or it would decline everything after it.)"""
    talk = []
    for m in messages:
        if m.get("end") == "refused":
            while talk and talk.pop()["role"] != "user":
                pass
        elif m["text"].strip():
            talk.append(m)
    kept, size = [], 0
    for m in reversed(talk):
        size += len(m["text"])
        if kept and size > most:
            break
        kept.insert(0, m)
    while len(kept) > 1 and kept[0]["role"] != "user":
        kept.pop(0)
    out = []
    for m in kept:
        if out and out[-1]["role"] == m["role"]:
            out[-1]["content"] += "\n\n" + m["text"]
        else:
            out.append({"role": m["role"], "content": m["text"]})
    return out, len(talk) - len(kept)


def events(read, stop):
    """The JSON of each event of a stream of server-sent events; `read()` gives its next bytes, none at the end."""
    held = b""
    while not stop.is_set():
        piece = read()
        *lines, held = (held + (piece or b"\n")).split(b"\n")
        for line in lines:
            # (Comments, which keep the connection open, and the events' names are passed over; "[DONE]" is no JSON.)
            if line.startswith(b"data:"):
                try:
                    said = json.loads(line[5:])
                except ValueError:
                    continue
                if isinstance(said, dict):
                    yield said
        if not piece:
            return
    raise Stopped


class Provider:
    """The model Configure has set, asked through the Net module, which adds the key and chooses the address."""

    def __init__(self, asker, settings):
        self.asker, self.settings, self.answer = asker, settings, None
        self.who, self.model = NAMES[settings["provider"]], settings["model"]
        if settings["provider"] == "compatible":
            self.who = urllib.parse.urlsplit(settings["address"]).netloc or self.who
        self.anthropic = settings["provider"] == "anthropic"

    def body(self, messages):
        """What is sent, and all of it: the model's name, the instructions above, the conversation, and how to answer."""
        if self.anthropic:
            return {"model": self.model, "max_tokens": ANSWER_MOST, "system": SYSTEM, "messages": messages, "stream": True}
        body = {"model": self.model, "messages": [{"role": "system", "content": SYSTEM}, *messages], "stream": True, "stream_options": {"include_usage": True}}
        # (OpenAI's own words, which others may refuse: a limit to the answer, and that it is not to be stored for the account.)
        return {**body, "max_completion_tokens": ANSWER_MOST, "store": False} if self.settings["provider"] == "openai" else body

    def ask(self, messages, say, stop):
        """One request. `say(text)` is given each piece. Returns {"end": "stop" | "length" | "refused", "used": tokens or None}."""
        import ossys
        sent = json.dumps(self.body(messages), ensure_ascii=False).encode("utf-8", "replace")
        if len(sent) > 1_000_000:
            raise Failure("That is too long for this model.", long=True)
        try:
            r = self.asker.ask(sent)
        except ossys.Error as e:
            raise Stopped if stop.is_set() else unasked(e.code, self.who) from None
        self.answer = r["body"]

        def read():
            try:
                return bytes(r["body"].read(65536))
            except (ossys.Error, ossys.CallError) as e:
                raise Stopped if stop.is_set() else Failure(f"The connection to {self.who} was lost.", again=getattr(e, "code", "") != "intr") from None
        try:
            if r["status"] != 200:
                body = b""
                while len(body) < 65536 and (piece := read()):
                    body += piece
                raise explain(r["status"], body, self.who, self.model, r["retry_after"])
            return (self.read_anthropic if self.anthropic else self.read_openai)(events(read, stop), say)
        finally:
            self.answer = None
            self.close(r["body"])

    def read_openai(self, stream, say):
        end = used = None
        for e in stream:
            if e.get("error"):
                raise self.broken(e)
            for c in e.get("choices") or ():
                if words := (c.get("delta") or {}).get("content"):
                    say(words)
                end = c.get("finish_reason") or end
            if u := e.get("usage"):
                used = u.get("total_tokens") or (u.get("prompt_tokens") or 0) + (u.get("completion_tokens") or 0)
        if end is None:
            raise Failure(f"{self.who} broke off before the end of the answer.", again=True)
        return {"end": {"length": "length", "content_filter": "refused"}.get(end, "stop"), "used": used}

    def read_anthropic(self, stream, say):
        # (Events and kinds of text not known are passed over, as its documentation asks. Its thinking is not kept, nor sent back.)
        end, used = None, {}
        for e in stream:
            kind = e.get("type")
            if kind == "error":
                raise self.broken(e)
            if kind == "content_block_delta" and e["delta"].get("type") == "text_delta":
                say(e["delta"]["text"])
            elif kind in ("message_start", "message_delta"):
                used.update({k: v for k, v in ((e.get("message") or e).get("usage") or {}).items() if k.endswith("_tokens") and isinstance(v, int)})
                end = (e.get("delta") or {}).get("stop_reason") or end
        if end is None:
            raise Failure(f"{self.who} broke off before the end of the answer.", again=True)
        return {"end": {"max_tokens": "length", "model_context_window_exceeded": "length", "refusal": "refused"}.get(end, "stop"), "used": sum(used.values()) or None}

    def broken(self, e):
        """The Failure for an error that comes inside a stream."""
        said = e.get("error")
        code = said.get("code") if isinstance(said, dict) else None
        return explain(code if isinstance(code, int) else KINDS.get(said.get("type") if isinstance(said, dict) else "", 500), e, self.who, self.model)

    @staticmethod
    def close(answer):
        import ossys
        try:
            answer.close()
        except (ossys.Error, ossys.CallError, OSError):
            pass

    def halt(self):
        """Gives up the answer that is coming (called by another thread, the stop already set)."""
        if (answer := self.answer) is not None:
            self.close(answer)


class Inside:
    """The model inside OSSys: /usr/bin/llama-talk (its protocol is at the top of talk.cpp), started with the first question and
    kept, the model in its memory, until `close`."""

    who, model = "The model inside OSSys", ""

    def __init__(self, path, threads):
        self.command = ["/usr/bin/llama-talk", "-m", path, "-t", str(threads)]
        self.process, self.busy, self.lock = None, False, threading.Lock()

    def line(self):
        said = self.process.stdout.readline()
        if not said:
            self.close()
            raise Failure("The model inside OSSys stopped. It needs about 1.5 GB of memory: close some programs and try again.")
        return json.loads(said)

    def ask(self, messages, say, stop):
        if self.process is None or self.process.poll() is not None:
            self.close()
            try:
                # (By the processor: llama.cpp hands long sums to a graphics card it finds, layers there or not, and its 16-bit
                # shaders spoil this model's: ADR 0167.)
                self.process = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                                env={**os.environ, "OSSYS_WEBGPU": "0"})
            except OSError as e:
                raise Failure(f"The model inside OSSys could not be started: {e.strerror or e}.") from None
            if "error" in (first := self.line()):
                self.close()
                raise Failure(f"The model inside OSSys could not be started: {show(first['error'])}.")
        if stop.is_set():
            raise Stopped
        with self.lock:
            self.busy = True
            self.write({"messages": [{"role": "system", "content": SYSTEM}, *messages]})
            if stop.is_set():
                self.write({})
        try:
            while True:
                said = self.line()
                if "text" in said:
                    say(said["text"])
                elif said.get("done") == "stopped":
                    raise Stopped
                elif "done" in said:
                    return {"end": said["done"], "used": 0}
                elif said.get("error") == "too-long":
                    raise Failure("That is too long for the model inside OSSys, which holds about 2,500 words at a time.", long=True)
                else:
                    raise Failure(f"The model inside OSSys failed: {show(said.get('error', ''))}.")
        finally:
            with self.lock:
                self.busy = False

    def write(self, line):
        try:
            self.process.stdin.write(json.dumps(line).encode() + b"\n")
            self.process.stdin.flush()
        except (OSError, AttributeError, ValueError):
            pass   # (it has ended: `line` says so)

    def halt(self):
        with self.lock:
            if self.busy:
                self.write({})

    def close(self):
        """Ends the program, which gives the model's memory back."""
        p, self.process = self.process, None
        if p is not None:
            p.kill()
            p.wait()
            p.stdin.close()
            p.stdout.close()


def converse(model, messages, say, stop):
    """Answers the last of `messages`. Returns {"text", "end", "left_out", "used", "why"}: `end` is "stop", "length", "refused",
    "stopped" (by the user) or "failed" (`why` is then the Failure); `text` is what came, all the same. (A model is offered no
    tools. A later version's go here: an answer that asks for one is added to `messages` with what it gave, and asked again.)"""
    text, most, tries, left_out, used, sent = [], SENT_MOST, 0, 0, 0, []

    def take(words):
        text.append(words)
        say(words)

    def result(end, why=None):
        # (Where the provider gave no count, one is made: four characters to a token.)
        guess = 0 if isinstance(model, Inside) else (sum(len(m["content"]) for m in sent) + len(SYSTEM) + sum(map(len, text))) // 4
        return {"text": "".join(text), "end": end, "left_out": left_out, "used": used or (guess if end != "failed" or text else 0), "why": why}

    while True:
        try:
            sent, left_out = fit(messages, most)
            done = model.ask(sent, take, stop)
            used = done["used"]
            return result(done["end"])
        except Stopped:
            return result("stopped")
        except Failure as e:
            if stop.is_set():
                return result("stopped")
            if e.long and not text and len(sent) > 1:
                most = sum(len(m["content"]) for m in sent) // 2
                continue
            if not e.again or text or tries >= len(WAITS):
                return result("failed", e)
            wait = max(WAITS[tries], e.wait)
            tries += 1
            if wait > WAIT_MOST:
                return result("failed", e)
            if stop.wait(wait):
                return result("stopped")
