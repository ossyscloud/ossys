"""!PIA's workings that are not windows: what is asked of Private Internet Access's servers, and what of their
answers is let through. Written from PIA's published scripts and documentation for connecting by hand
(github.com/pia-foss/manual-connections, MIT), whose certificate authority is in this directory (LICENSE.ca).

    sign_in(user, password)            the token the rest is asked with (a day's)
    regions()                          PIA's list of regions, its signature checked
    add_key(server, token, public)     registers a WireGuard key with a server: the tunnel's address, key, port, DNS
    signature(gateway, server, token)  a port to be forwarded, signed by PIA; bind(...) asks a server to forward it

Every request is /bin/curl's, given all of it on its standard input (its options, so the token and the password too): never
on a command line, in the environment or in a file. Servers are asked by their address and checked by their name
against PIA's own authority, as PIA's scripts do; the sign-in and the list are on the public web, checked against the
usual authorities. Nothing a server says is shown but through these checks: an answer is JSON of a known shape, or it
is an error here in words of ours. No redirect is followed.
"""

import base64
import datetime
import hashlib
import html
import ipaddress
import json
import os
import re
import subprocess
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN_SECONDS = 24 * 3600 - 300  # (a token is good for a day)
REBIND_SECONDS = 15 * 60
SERVERS_TRIED = 3

# The key PIA signs its list of servers with (SHA-256, RSA PKCS #1 v1.5, base64 after the JSON), which its own
# applications check it by: a public fact, read from them.
LIST_KEY = """
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzLYHwX5Ug/oUObZ5eH5PrEwmfj4E/YEfSKLgFSsyRGGsVmmjiXBmSbX2s3xbj/ofuvYtkMkP
/VPFHy9E/8oxY+cRjPzydxz46LPY7jpEw1NHZjOyTeUero5e1nkLhiQqO/cMVYmUnuVcuFfZyZvc8Apx5fBrIp2oWpF/G9tpUZfUUJaaHiXDtuYP8o8V
hYtyjuUu3h7rkQFoMxvuoOFH6nkc0VQmBsHvCfq4T9v8gyiBtQRy543leapTBMT34mxVIQ4ReGLPVit/6sNLoGLbgSnGe9Bk/a5V/5vlqeemWF0hgoRt
UxMtU1hFbe7e8tSq1j+mu0SHMyKHiHd+OsmUIQIDAQAB
"""


class PiaError(Exception):
    """Something that could not be done, said plainly in one sentence."""


class SignInAgain(PiaError):
    """PIA no longer takes the token."""


class Refused(PiaError):
    """A server understood and said no."""


class Unreachable(PiaError):
    """The server did not answer: another may."""


class Place:
    """Where PIA is. PIA_STAND_IN names a file (JSON) that says otherwise, for tests: its windows then say so, and a
    token kept for one place is never sent to another (`mark`)."""

    def __init__(self, stand_in=None):
        d, self.mark, self.stand_in = {}, "", bool(stand_in)
        if stand_in:
            with open(stand_in, encoding="utf-8") as f:
                text = f.read()
            d, self.mark = json.loads(text), hashlib.sha256(text.encode()).hexdigest()
        self.token_url = d.get("token", "https://www.privateinternetaccess.com/api/client/v2/token")
        self.list_url = d.get("list", "https://serverlist.piaservers.net/vpninfo/servers/v6")
        self.web_ca = d.get("ca")  # (None: the image's bundle)
        self.ca = d.get("ca", os.path.join(HERE, "ca.rsa.4096.crt"))
        self.list_key = d.get("key", LIST_KEY)
        self.key_port, self.forward_port = int(d.get("key_port", 1337)), int(d.get("forward_port", 19999))


def show(s, most=80):
    """Text from a server as it may be shown: one line, no control characters, not long."""
    s = "".join(c if c.isprintable() else " " for c in str(s or ""))
    return s if len(s) <= most else s[:most - 3] + "..."


def esc(s):
    """The only way text from a server goes into a document."""
    return html.escape(show(s), quote=True)


# ---- Asking ----

def _quoted(s):
    """A value in curl's configuration syntax."""
    if "\0" in s:
        raise PiaError("That has a character in it that cannot be sent.")
    for a, b in (("\\", "\\\\"), ('"', '\\"'), ("\n", "\\n"), ("\r", "\\r"), ("\t", "\\t"), ("\v", "\\v")):
        s = s.replace(a, b)
    return f'"{s}"'


WRONG = {60: "its certificate could not be checked, so nothing was sent to it", 28: "it did not answer in time",
         6: "its name could not be looked up", 7: "it could not be reached", 63: "its answer was too long"}


def ask(who, url, ca=None, at=None, form=(), query=(), seconds=15, most=65536):
    """One request (a POST of `form`, else a GET with `query`), to the address `at` if given in place of the name's own:
    (status, body). `who` is what an error calls the server."""
    lines = [("url", url), ("proto", "=https"), ("max-time", str(seconds)), ("connect-timeout", "10"), ("max-filesize", str(most)),
             ("noproxy", "*"), ("write-out", "\n%{http_code}")]
    if ca:
        lines.append(("cacert", ca))
    if at:
        host, port = re.fullmatch(r"https://([^/:]+):(\d+)/.*", url).groups()
        lines.append(("connect-to", f"{host}:{port}:{at}:{port}"))
    lines += [("form-string", f"{k}={v}") for k, v in form]
    lines += [("data-urlencode", f"{k}={v}") for k, v in query]
    config = "silent\ntlsv1.2\n" + ("get\n" if query else "") + "".join(f"{k} = {_quoted(v)}\n" for k, v in lines)
    try:
        # (Nothing of this program's environment goes with it: no proxy, no file of curl's own, no log of keys.)
        p = subprocess.Popen(["/bin/curl", "--disable", "--config", "-"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env={"PATH": "/bin"}, close_fds=True)
        out, _ = p.communicate(config.encode())
    except OSError:
        raise PiaError("curl, which makes PIA's requests, could not be started.") from None
    if p.returncode:
        kind = Unreachable if p.returncode in (6, 7, 28, 35, 52, 56) else PiaError
        raise kind(f"{who} did not answer as it should: {WRONG.get(p.returncode, 'the connection failed')}.")
    body, _, status = out.rpartition(b"\n")
    return int(status), body


def _json(who, body):
    try:
        d = json.loads(body)
    except (ValueError, RecursionError):
        d = None
    if not isinstance(d, dict):
        raise PiaError(f"{who} gave an answer that is not one of PIA's.")
    return d


def sign_in(place, user, password):
    """The token for a user name and password, neither of which is kept."""
    who = "PIA's sign-in server"
    if not user or not password:
        raise PiaError("Give your PIA user name and password.")
    status, body = ask(who, place.token_url, ca=place.web_ca, form=(("username", user), ("password", password)), seconds=25)
    if status in (401, 403):
        raise PiaError("PIA did not accept that user name and password.")
    if status == 429:
        raise PiaError("PIA has had too many tries at signing in: wait a while, then try again.")
    if status // 100 != 2:
        raise PiaError(f"{who} could not sign you in (its answer was {status}).")
    token = _json(who, body).get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[\x21-\x7e]{8,2048}", token):
        raise PiaError(f"{who} gave no token.")
    return token


# ---- The regions ----

class Region:
    def __init__(self, id, name, forwards, servers):
        self.id, self.name, self.forwards, self.servers = id, name, forwards, servers


class Server:
    """A WireGuard server: its address, and the name its certificate has."""

    def __init__(self, ip, name):
        self.ip, self.name = ip, name


def signed(key, data, signature):
    """Whether `signature` is `key`'s (a 2048-bit RSA public key, base64 of its usual form) of `data`."""
    der = base64.b64decode("".join(line for line in key.split("\n") if "-----" not in line))
    if len(der) != 294 or der[-5:] != b"\x02\x03\x01\x00\x01" or len(signature) != 256:
        return False
    got = pow(int.from_bytes(signature, "big"), 65537, int.from_bytes(der[-261:-5], "big")).to_bytes(256, "big")
    tail = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(data).digest()
    return got == b"\0\1" + b"\xff" * (256 - 3 - len(tail)) + b"\0" + tail


def _address(text, place, private=False):
    """An IPv4 address that may be what it is said to be: a server's on the internet, or (`private`) one inside the tunnel."""
    try:
        ip = ipaddress.IPv4Address(text if isinstance(text, str) else "")
    except ValueError:
        return None
    if ip.is_multicast or ip.is_unspecified or ip.is_link_local or ip.is_reserved:
        return None
    if private:
        return None if ip.is_loopback else str(ip)
    return str(ip) if ip.is_global or place.stand_in else None


def _server(d, place):
    ip, name = (_address(d.get("ip"), place), d.get("cn")) if isinstance(d, dict) else (None, None)
    return Server(ip, name) if ip and isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,62}", name) else None


def regions(place):
    """PIA's regions that have WireGuard servers, by name."""
    who = "PIA's list of servers"
    status, body = ask(who, place.list_url, ca=place.web_ca, seconds=30, most=4 << 20)
    if status != 200:
        raise PiaError(f"{who} could not be fetched (the answer was {status}).")
    end = body.rfind(b"}") + 1
    try:
        good = signed(place.list_key, body[:end], base64.b64decode(b"".join(body[end:].split()), validate=True))
    except ValueError:
        good = False
    if not good:
        raise PiaError(f"{who} is not signed by PIA, so it is not used.")
    found, names = [], set()
    for r in _json(who, body[:end]).get("regions") or []:
        if not isinstance(r, dict) or r.get("offline") is True or not isinstance(r.get("servers"), dict):
            continue
        rid, name = r.get("id"), show(r.get("name"), 48).strip()
        servers = [s for s in (_server(d, place) for d in r["servers"].get("wg") or []) if s]
        if not (isinstance(rid, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", rid) and name and servers):
            continue
        if name in names:
            name = f"{name} ({rid})"
        names.add(name)
        found.append(Region(rid, name, r.get("port_forward") is True, servers))
    if not found:
        raise PiaError(f"{who} has no region with a WireGuard server.")
    return sorted(found, key=lambda r: r.name.casefold())


# ---- A key registered ----

def _asked(place, who, server, at, port, path, query):
    """A call of a VPN server's own API: PIA's authority, the server's name, the address given. Its answer, "status" OK."""
    status, body = ask(who, f"https://{server.name}:{port}/{path}", ca=place.ca, at=at, query=query)
    d = _json(who, body) if status == 200 else {}
    if status in (401, 403) or d.get("status") != "OK":
        raise Refused(f"{who} refused the request.")
    return d


def add_key(place, server, token, public):
    """Registers a public key with a server. What the tunnel is to be, as the tunnel interface takes it (no private key:
    the Net module has it), the address given and the gateway inside the tunnel."""
    who = f"PIA's server {server.name}"
    try:
        d = _asked(place, who, server, server.ip, place.key_port, "addKey", (("pt", token), ("pubkey", public)))
    except Refused:
        raise SignInAgain(f"{who} refused the key: the sign-in may have run out, so sign in again.") from None
    try:
        key = base64.b64decode(d.get("server_key") or "", validate=True)
    except (ValueError, TypeError):
        key = b""
    port, mine = d.get("server_port"), d.get("peer_ip")
    mine = _address(mine.removesuffix("/32") if isinstance(mine, str) else None, place, private=True)
    gateway = _address(d.get("server_vip"), place, private=True)
    servers = d.get("dns_servers")
    # (A name server that is the server's own outer address would be asked outside the tunnel: not taken.)
    dns = [a for a in (_address(x, place, private=True) for x in (servers if isinstance(servers, list) else [])[:4]) if a and a != server.ip]
    if len(key) != 32 or type(port) is not int or not 0 < port < 65536 or not mine or mine == server.ip or not dns or d.get("peer_pubkey", public) != public:
        raise PiaError(f"{who} gave an answer that a tunnel cannot be made from.")
    raw = lambda a: ipaddress.IPv4Address(a).packed  # noqa: E731
    config = {"private_key": b"", "addresses": [{"ip": raw(mine), "bits": 32}], "dns": [raw(a) for a in dns], "mtu": 0,
              "public_key": key, "preshared_key": b"", "endpoint": f"{server.ip}:{port}",
              "allowed_ips": [{"ip": bytes(4), "bits": 0}], "keepalive": 25}
    return config, mine, gateway if gateway != server.ip else None


# ---- A port forwarded ----

class Port:
    """A port PIA has given, signed: the payload and signature are what each binding shows."""

    def __init__(self, payload, signature):
        self.payload, self.signature = payload, signature
        try:
            d = json.loads(base64.b64decode(payload, validate=True))
            self.number = d["port"]
            # (Nanoseconds in it, and a Z: neither read by every fromisoformat.)
            self.until = datetime.datetime.strptime(d["expires_at"][:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc).timestamp()
        except (ValueError, TypeError, KeyError, RecursionError):
            raise PiaError("PIA gave a port in a form that cannot be read.") from None
        if type(self.number) is not int or not 1024 <= self.number < 65536 or not isinstance(signature, str) or len(payload) + len(signature) > 4096:
            raise PiaError("PIA gave a port that cannot be used.")

    def lasts(self):
        """Whether it is good for a day more at least."""
        return self.until > time.time() + 86400


def signature(place, server, gateway, token):
    d = _asked(place, "PIA's port forwarding", server, gateway, place.forward_port, "getSignature", (("token", token),))
    if not isinstance(d.get("payload"), str):
        raise PiaError("PIA's port forwarding gave no port.")
    return Port(d["payload"], d.get("signature"))


def bind(place, server, gateway, port):
    """Asks the server to forward the port to this tunnel, for a quarter of an hour and a little more."""
    _asked(place, "PIA's port forwarding", server, gateway, place.forward_port, "bindPort", (("payload", port.payload), ("signature", port.signature)))
