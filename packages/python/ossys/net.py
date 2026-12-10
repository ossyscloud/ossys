"""ossys.net: the network as OSSys provides it (the Net module, ossys:net/network).

    from ossys import net
    with net.urlopen("https://pypi.org/pypi/pip/json") as r:
        print(r.status, r.json()["info"]["version"])

The standard socket, http.client and urllib work as on any system for plain http: URLs and
for other protocols, through whichever transport OSSys has (Configure > Network). The ssl
module (and so https: in urllib, http.client and pip) needs the ossys-netd helper, as TLS
needs a real stream to the server. Here https: URLs work without it: the browser makes the
request (with fetch), whatever the transport. That reaches servers that allow cross-origin
requests (send CORS headers), as PyPI does; the headers a response shows are the ones the
browser lets a page see.

    status()            what carries traffic: {"transport", "mode", "relay", "relay_name",
                        "features", "message"}
    resolve(name)       the addresses of a name, as strings
    echo(host)          one echo request: {"round_trip_us", "ttl", "responder", "icmp",
                        "method"}. icmp is False when it was not ICMP that was timed (the
                        browser alone has none: "method" says what it was, "https")
    http_request(...)   any HTTP request, returning a Response
    urlopen(url, ...)   like urllib.request.urlopen, raising HTTPError for 4xx and 5xx
    redirect_uri()      where a sign-in page (OAuth 2.0) sends the browser back to OSSys
    take_redirect(state, timeout=0)
                        what came back there with that state (the query: "code=...&state=..."),
                        or None if nothing has (yet)
    websocket(url, protocols=(), headers=None, timeout=None)
                        a WebSocket: send(str | bytes), recv(timeout) -> str,
                        bytes, or None once closed; close(code, reason); iteration over what
                        arrives; a `with` block; fileno(), a descriptor that select, poll,
                        selectors and asyncio see (readable while a message waits or once
                        closed, writable while a send would be taken). Through the ossys-netd helper it may carry
                        headers (an Origin among them) and use ws: from an https: page; in the
                        browser alone it sends the page's Origin and no headers of its own.
    connect(url, ...)   the same for asyncio: `async with await net.connect(url) as ws`, then
                        `await ws.send(...)`, `await ws.recv()`, `async for message in ws`; it
                        waits through the event loop (add_reader on fileno()), not in threads
"""

import http.client
import json as _json
import os as _os
import time as _time
import urllib.error

import _ossys
import ossys

__all__ = ["status", "resolve", "echo", "http_request", "urlopen", "redirect_uri", "take_redirect", "websocket", "connect",
           "WebSocket", "AsyncWebSocket", "WebSocketClosed", "Response", "NetError"]

_service = None
# The largest body sent in one call: a call carries at most 1 MiB, the rest of the request with it.
_ONE_CALL = 768 * 1024


def _net():
    global _service
    if _service is None:
        try:
            _service = ossys.lookup("ossys:net/network@0.4")
        except LookupError:
            raise NetError("network-down", "the Net module is not loaded") from None
    return _service


class NetError(OSError):
    """A network call failed: `code` is the interface's error ("network-unreachable", ...)."""

    def __init__(self, code, message=""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code


def _call(method, *args, on=None):
    global _service
    try:
        try:
            return getattr(on or _net(), method)(*args)
        except ossys.CallError as e:
            # The Net module has been loaded again since the handle was looked up (it has a worker of
            # its own, and is ended and reloaded if it fails): the call was never carried out. A call
            # on the interface itself is made again on the new instance, once; an object of the old
            # one (a response's body) is gone with it.
            if e.status == "no-such-method":
                raise NetError("not-supported", "the Net module loaded is older than this program (it wants net 0.5)") from None
            if e.status != "revoked":
                raise
            if on is not None:
                raise NetError("network-down", "the Net module was loaded again: this connection is gone") from None
            _service = None
            try:
                return getattr(_net(), method)(*args)
            except ossys.CallError:
                raise NetError("network-down", "the Net module is not answering") from None
    except ossys.Error as e:
        message = ""
        if e.code not in ("no-name", "intr", "timed-out", "invalid", "again"):
            try:
                message = _net().status()["message"]
            except Exception:  # (only for the explanation)
                pass
        raise NetError(e.code, message) from None


def status():
    """What carries network traffic now, and why."""
    return _call("status")


def _ip(raw):
    raw = bytes(raw)
    if len(raw) == 4:
        return ".".join(str(b) for b in raw)
    if len(raw) == 16:
        import ipaddress
        return str(ipaddress.IPv6Address(raw))
    return ""


def resolve(name, family=0):
    """The addresses of `name` (family 4, 6, or 0 for both), as strings."""
    return [_ip(a) for a in _call("resolve", name, family)]


def echo(host, sequence=1, size=56, timeout=5.0):
    """One echo request to `host`. See the module's description for what comes back."""
    r = _call("echo", host, sequence, size, int(timeout * 1000))
    r = dict(r)
    r["responder"] = _ip(r["responder"])
    return r


class Response:
    """An HTTP response: status, reason, url, headers (an http.client.HTTPMessage), and the
    body, read with read() as it arrives. Usable in a `with` block."""

    def __init__(self, r):
        self.status = r["status"]
        self.reason = r["status_text"] or http.client.responses.get(self.status, "")
        self.url = r["url"]
        self.headers = http.client.HTTPMessage()
        for h in r["headers"]:
            self.headers[h["name"]] = h["value"]
        self._body = r["body"]
        self._done = False

    code = property(lambda self: self.status)

    def getcode(self):
        return self.status

    def getheader(self, name, default=None):
        return self.headers.get(name, default)

    def geturl(self):
        return self.url

    def read(self, n=-1):
        """Up to `n` bytes of the body (all of what is left, if n is negative)."""
        if self._done:
            return b""
        out = bytearray()
        while n < 0 or len(out) < n:
            want = 1 << 18 if n < 0 else min(n - len(out), 1 << 18)
            try:
                piece = bytes(self._body.read(want))
            except ossys.Error as e:
                raise NetError(e.code) from None
            if not piece:
                self._done = True
                break
            out += piece
            if n >= 0:
                break
        return bytes(out)

    def text(self, encoding="utf-8"):
        return self.read().decode(encoding, "replace")

    def json(self):
        return _json.loads(self.read())

    def close(self):
        self._done = True
        self._body.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def __iter__(self):
        return iter(self.read().splitlines(keepends=True))


def http_request(method, url, headers=None, body=b"", timeout=None):
    """Makes an HTTP or HTTPS request with the browser's fetch. `headers` is a dict or a list
    of pairs; `body` bytes (or str, sent as UTF-8), at most 16 MiB (one of more than 768 KiB
    goes to the Net module in pieces, a call carrying at most 1 MiB)."""
    if isinstance(body, str):
        body = body.encode("utf-8")
    pairs = list(headers.items()) if isinstance(headers, dict) else list(headers or [])
    request = {
        "method": method.upper(), "url": url, "headers": [{"name": str(k), "value": str(v)} for k, v in pairs],
        "body": bytes(body or b""), "timeout_ms": int((timeout or 0) * 1000),
    }
    whole = request["body"]
    if len(whole) <= _ONE_CALL:
        return Response(_call("http_request", request))
    upload = _call("create_upload")
    try:
        for at in range(0, len(whole), 1 << 18):
            _call("write", whole[at:at + (1 << 18)], on=upload)
        request["body"] = b""
        return Response(_call("send", request, on=upload))
    finally:
        upload.close()


def urlopen(url, data=None, headers=None, method=None, timeout=None):
    """Like urllib.request.urlopen for a URL string: GET, or POST when there is `data`.
    Raises urllib.error.HTTPError for a 4xx or 5xx answer."""
    r = http_request(method or ("POST" if data is not None else "GET"), url, headers, data or b"", timeout)
    if r.status >= 400:
        raise urllib.error.HTTPError(r.url, r.status, r.reason, r.headers, None)
    return r


def redirect_uri():
    """Where a sign-in page sends the browser back to OSSys: "<origin>/oauth/callback.html" (the
    redirect URI to register for an OAuth 2.0 single-page application), or "" where there is none."""
    return _call("redirect_uri")


def take_redirect(state, timeout=0):
    """What came back to redirect_uri() with `state` (a random value of 22 to 256 letters, digits,
    "-" and "_", put in the sign-in address), as its query text, taken once; None if nothing has
    come within `timeout` seconds (0: does not wait)."""
    try:
        return _call("take_redirect", state, int(timeout * 1000))
    except NetError as e:
        if e.code == "again":
            return None
        raise


# ---- WebSockets (net 0.5.0) ------------------------------------------------

_PIECE = 768 * 1024          # the most sent in one call
_READABLE, _WRITABLE, _HANG_UP = 1, 2, 4
_WHY = {
    "not-supported": "headers of a WebSocket's own need the ossys-netd helper (Configure > Network): the browser alone cannot set them",
    "network-unreachable": "a ws: address from an https: page is mixed content, which the browser refuses: use wss:, or the ossys-netd helper",
    "connection-refused": "the WebSocket could not be opened (the browser does not say why: no server, TLS, the server refused, or a subprotocol it did not offer)",
}


class WebSocketClosed(NetError):
    """A send on a WebSocket that is closing or closed."""

    def __init__(self, ws):
        super().__init__("pipe", f"the WebSocket is closed ({ws.close_code} {ws.close_reason})".strip())


def _ms(timeout):
    return -1 if timeout is None else max(0, int(timeout * 1000))


class WebSocket:
    """A WebSocket, open. send() a str (a text message) or bytes (binary); recv() the next
    message, None once it has closed (close_code and close_reason then say how). Iterating
    gives each message until it closes. Usable in a `with` block, which closes it. fileno() is
    a descriptor for select, poll, selectors and asyncio (the handle made one: its calls are
    still made here, on the handle, which the descriptor holds)."""

    def __init__(self, handle, url):
        self._ws = handle
        self.url = url
        self._info = None
        # The handle made a descriptor: the descriptor holds it from now on, and
        # its number is asked of the descriptor at each call (a forked child holds it under another). -1: an
        # interpreter whose _ossys cannot (only the handle, as before); -2: let go.
        self._fd = -1
        make = getattr(_ossys, "websocket_fd", None)
        if make is not None:
            try:
                self._fd = make(handle._handle, _os.O_CLOEXEC)
            except OSError:
                self._fd = -1
            else:
                self._ws = ossys.Handle(handle._kind, handle._handle)
                handle._handle = None

    def _handle(self):
        if self._fd >= 0:
            self._ws._handle = _ossys.fd_handle(self._fd)
        return self._ws

    def _call(self, method, *args):
        return _call(method, *args, on=self._handle())

    def fileno(self):
        """The WebSocket's descriptor, for select, poll, selectors and asyncio's add_reader."""
        if self._fd < 0:
            raise ValueError("this WebSocket has no descriptor" if self._fd == -1 else "this WebSocket has been let go")
        return self._fd

    def info(self):
        """{"state", "url", "protocol", "extensions", "close_code", "close_reason", "clean", "buffered", "carried_by"}"""
        self._info = dict(self._call("info"))
        return self._info

    protocol = property(lambda self: (self._info or self.info())["protocol"])
    state = property(lambda self: self.info()["state"])
    close_code = property(lambda self: self.info()["close_code"])
    close_reason = property(lambda self: self.info()["close_reason"])
    carried_by = property(lambda self: (self._info or self.info())["carried_by"])

    def send(self, message, timeout=None):
        """Sends a str as a text message, bytes as a binary one, waiting for room (up to
        `timeout` seconds: TimeoutError then)."""
        binary = not isinstance(message, str)
        data = bytes(message) if binary else message.encode("utf-8")
        deadline = None if timeout is None else _time.monotonic() + timeout
        at = 0
        while True:
            piece = data[at:at + _PIECE]
            more = at + _PIECE < len(data)
            left = None if deadline is None else deadline - _time.monotonic()
            try:
                self._call("send", piece, binary, more, _ms(left))
            except NetError as e:
                if e.code == "intr":
                    continue  # (a signal: its handler runs as this returns to Python, then the send goes on)
                if e.code == "again":
                    raise TimeoutError("the WebSocket had no room in time") from None
                if e.code == "pipe":
                    raise WebSocketClosed(self) from None
                raise
            at += len(piece)
            if not more:
                return

    def recv(self, timeout=None):
        """The next message (str or bytes), waiting up to `timeout` seconds (None: as long as it
        takes; TimeoutError then); None once the WebSocket has closed."""
        deadline = None if timeout is None else _time.monotonic() + timeout
        parts = []
        binary = False
        while True:
            # (Once a message has begun, the rest of it is waited for whatever the timeout.)
            left = None if deadline is None or parts else deadline - _time.monotonic()
            try:
                got = self._call("receive", 1 << 18, _ms(left))
            except NetError as e:
                if e.code == "intr":
                    continue
                if e.code == "again":
                    raise TimeoutError("nothing came on the WebSocket in time") from None
                raise
            if got is None:
                return None
            binary = got["binary"]
            parts.append(bytes(got["data"]))
            if not got["more"]:
                whole = b"".join(parts)
                return whole if binary else whole.decode("utf-8", "replace")

    def poll(self, timeout=0):
        """Whether a message (or the close) is waiting, waiting up to `timeout` seconds (None: until there is)."""
        while True:
            try:
                return bool(self._call("poll", _READABLE, -1 if timeout is None else _ms(timeout)) & (_READABLE | _HANG_UP))
            except NetError as e:
                if e.code != "intr":
                    raise

    def close(self, code=1000, reason=""):
        """Starts the closing handshake (code 1000, or 3000 to 4999). recv() then gives what
        still comes before the close, then None."""
        if self._fd == -2 or (self._fd == -1 and self._ws._handle is None):
            return
        try:
            self._call("start_close", code, reason)
        except NetError as e:
            if e.code != "network-down":
                raise

    def shut(self):
        """Lets go of the WebSocket at once (closing it, code 1000, if it is open)."""
        if self._fd >= 0:
            fd, self._fd = self._fd, -2
            self._ws._handle = None
            _os.close(fd)
        elif self._fd == -1:
            self._ws.close()

    def __iter__(self):
        while True:
            message = self.recv()
            if message is None:
                return
            yield message

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        try:
            self.close()
        finally:
            self.shut()

    def __repr__(self):
        return f"<ossys WebSocket {self.url}>"


def websocket(url, protocols=(), headers=None, timeout=None):
    """Opens a WebSocket to a ws: or wss: URL, offering `protocols` (subprotocols), and returns a
    WebSocket once it is open. `headers` (a dict or pairs) need the ossys-netd helper."""
    pairs = list(headers.items()) if isinstance(headers, dict) else list(headers or [])
    hs = [{"name": str(k), "value": str(v)} for k, v in pairs]
    deadline = None if timeout is None else _time.monotonic() + timeout
    while True:
        left = 0 if deadline is None else max(1, int((deadline - _time.monotonic()) * 1000))
        try:
            return WebSocket(_call("websocket_open", url, list(protocols), hs, left), url)
        except NetError as e:
            if e.code == "intr":
                continue
            if e.code == "timed-out":
                raise TimeoutError(f"the WebSocket to {url} did not open in time") from None
            if e.code in _WHY:
                raise NetError(e.code, _WHY[e.code]) from None
            raise


class AsyncWebSocket:
    """A WebSocket for asyncio. It waits through the event loop: add_reader and add_writer on
    the WebSocket's descriptor, then calls that do not wait. (Under an interpreter whose _ossys
    cannot make one a descriptor, it waits in threads, a short while at a time, as before.)"""

    _SLICE = 0.25

    def __init__(self, ws):
        self.ws = ws
        self._parts = []

    url = property(lambda self: self.ws.url)
    protocol = property(lambda self: self.ws.protocol)
    close_code = property(lambda self: self.ws.close_code)
    close_reason = property(lambda self: self.ws.close_reason)

    async def _ready(self, writing):
        """Until the event loop says the descriptor is readable (or writable)."""
        import asyncio
        loop = asyncio.get_running_loop()
        done = loop.create_future()
        fd = self.ws.fileno()

        def woken():
            if not done.done():
                done.set_result(None)
        (loop.add_writer if writing else loop.add_reader)(fd, woken)
        try:
            await done
        finally:
            (loop.remove_writer if writing else loop.remove_reader)(fd)

    async def send(self, message):
        import asyncio
        while True:
            try:
                return self.ws.send(message, timeout=0)
            except TimeoutError:
                if self.ws._fd >= 0:
                    await self._ready(True)
                else:
                    await asyncio.to_thread(self.ws._call, "poll", _WRITABLE, int(self._SLICE * 1000))

    async def recv(self):
        """The next message, or None once closed."""
        import asyncio
        if self.ws._fd < 0:
            while not await asyncio.to_thread(self.ws.poll, self._SLICE):
                pass
            return await asyncio.to_thread(self.ws.recv)
        # Pieces are taken as they come, never waited for here: a message's rest is waited for by the loop too.
        while True:
            try:
                got = self.ws._call("receive", 1 << 18, 0)
            except NetError as e:
                if e.code not in ("again", "intr"):
                    raise
                await self._ready(False)
                continue
            if got is None:
                return None
            self._parts.append(bytes(got["data"]))
            if not got["more"]:
                whole, self._parts = b"".join(self._parts), []
                return whole if got["binary"] else whole.decode("utf-8", "replace")

    def fileno(self):
        return self.ws.fileno()

    async def close(self, code=1000, reason=""):
        self.ws.close(code, reason)

    def __aiter__(self):
        return self

    async def __anext__(self):
        message = await self.recv()
        if message is None:
            raise StopAsyncIteration
        return message

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        try:
            self.ws.close()
        finally:
            self.ws.shut()


async def connect(url, protocols=(), headers=None, timeout=None):
    """websocket() for asyncio: an AsyncWebSocket, once open."""
    import asyncio
    return AsyncWebSocket(await asyncio.to_thread(websocket, url, protocols, headers, timeout))
