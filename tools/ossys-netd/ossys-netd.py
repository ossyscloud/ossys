#!/usr/bin/env python3
"""ossys-netd: a relay that lets OSSys, running in your browser, use your network.

A web page cannot open a TCP or UDP connection, send a ping, or look up a name
the way a program can. This helper can. You run it on your own computer; OSSys
connects to it over a WebSocket on this machine and asks it to open
connections, send datagrams, resolve names and send ICMP echoes. Traffic leaves
from your own address.

ON A SITE'S SERVER (--tickets)
  Run beside a sign-in gate on the server OSSys is served from, it
  is the site's relay, reached at wss://<site>/relay through the web server. A page
  then needs a ticket the gate signed for an account allowed networking, not the
  pairing token; each account is held to its limits (connections at once, bytes a
  day), only public destinations are reached (never private, local, CGNAT,
  multicast, cloud metadata or the server's own addresses, nor port 25), and every
  connection is reported to the gate. A UDP stream there is bound to a port the
  relay chooses and hears only from addresses and ports it has sent to, as behind
  a NAT, so nothing outside reaches in. See PROTOCOL.md, "Tickets".

WHAT IT LETS A WEB PAGE DO
  A page that has the pairing token, and is served from an allowed origin, can
  make this computer open outgoing TCP connections and send UDP datagrams to
  any host and port your computer can reach (including your own LAN, unless
  --no-private), open WebSockets (ws: and wss:) to them with headers of its
  choosing, resolve names, and ping. It cannot listen for incoming
  connections, read or write files, or run commands. Port 25 is refused. A UDP
  stream it opens hears from any sender on its port, as a program's own UDP
  socket on this computer would (your firewall applies).

HOW TO STOP IT
  Press Ctrl-C in the window it runs in (or kill the process). Everything it
  opened is closed at once.

The wire protocol is PROTOCOL.md beside this file. This file is the whole
program: Python 3.9 or later, standard library only. Its parts, in order:
errors, addresses, policy, WebSocket server, ICMP echo, streams, WebSockets
for OSSys's programs, sessions, the server, tokens, the command line.
"""

import argparse
import asyncio
import base64
import collections
import errno
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import ssl
import struct
import sys
import time
import urllib.parse

VERSION = "0.5"
NAME = "ossys-netd " + VERSION
PROTOCOL_VERSION = 1
URL_PATH = "/ossys-net/1"
DEFAULT_PORT = 7677
DEFAULT_ORIGINS = ["http://localhost:5173"]

MAX_PAYLOAD = 65536              # payload of one frame (protocol)
MAX_MESSAGE = 5 + MAX_PAYLOAD    # one WebSocket message: header and payload
INITIAL_CREDIT = 262144          # per direction, per TCP stream (protocol)
CREDIT_STEP = 32768              # give credit back in chunks at least this big
HELLO_DEADLINE = 5.0             # seconds from the upgrade to a valid HELLO
HANDSHAKE_TIMEOUT = 10.0         # seconds to send the HTTP upgrade request
FRAME_TIMEOUT = 30.0             # seconds between the pieces of one frame
IDLE_PING = 30.0                 # ping a silent client this often; give up on the third
CONNECT_TIMEOUT = 15.0           # per address tried
RESOLVE_TIMEOUT = 10.0
MAX_REQUESTS = 16                # RESOLVE and ECHO requests in flight at once
UDP_QUEUE = 1 << 20              # bytes of datagrams a UDP stream holds for OSSys; more are dropped, and counted
UDP_OVERHEAD = 64                # what each datagram held counts for beside its bytes (so empty ones are bounded too)
WS_BACKLOG = 1 << 20             # drop datagrams while this much is unsent to OSSys
UDP_PEERS = 64                   # --tickets: the addresses and ports a UDP stream has sent to, heard from (oldest go first)
UDP_PEER_AGE = 180.0             # --tickets: and for how long after the last datagram either way
AUTH_FAIL_DELAY = 1.0            # seconds before answering a wrong token
WS_MESSAGE_LIMIT = 16 << 20      # a program's WebSocket: the largest message either way
WS_HANDSHAKE_LIMIT = 16384       # bytes of the server's answer to the opening handshake
WS_CLOSE_WAIT = 5.0              # seconds a server has to answer a close
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
TICKET_MOST = 2048               # bytes of a ticket (--tickets)
REPORT_QUEUE = 20000             # reports waiting for the gate; beyond, the oldest are lost (and said so)
REPORT_EVERY = 60.0              # seconds between reports of the bytes each account moved
SESSIONS_PER_ACCOUNT = 4         # WebSockets one account may have open at once (--tickets)

log = logging.getLogger("ossys-netd")

# Operations (protocol), OSSys to relay, then relay to OSSys.
HELLO, OPEN_TCP, OPEN_UDP, DATA, CLOSE, SHUTDOWN, CREDIT, RESOLVE, ECHO, OPEN_WS, WS_CLOSE = range(1, 12)
WELCOME, OPENED, R_DATA, CLOSED, EOF, R_CREDIT, RESOLVED, ECHOED, WS_OPENED, WS_CLOSED, ERROR = (
    0x81, 0x82, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8A, 0x8B, 0x8F)
WS_BINARY, WS_MORE = 0x01, 0x02  # the first byte of DATA on a WebSocket stream

# Error codes (protocol).
(REFUSED, NET_UNREACHABLE, HOST_UNREACHABLE, TIMED_OUT, RESET, NOT_FOUND, DENIED,
 INVALID, AUTH, UNSUPPORTED, TOO_MANY, ADDRESS_IN_USE, FAILED) = range(1, 14)


# ---------------------------------------------------------------- errors


class NetError(Exception):
    """A failure with a protocol error code and a message for people."""

    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


class Fatal(Exception):
    """A failure that ends the whole connection (ERROR on stream 0, then close)."""

    def __init__(self, code, message, ws_code=1002):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.ws_code = ws_code


class ProtocolError(ValueError):
    """A malformed payload."""


_ERRNO_CODES = {}


def _map(code, *names):
    for name in names:
        number = getattr(errno, name, None)
        if number is not None:
            _ERRNO_CODES[number] = code


_map(REFUSED, "ECONNREFUSED", "WSAECONNREFUSED")
_map(NET_UNREACHABLE, "ENETUNREACH", "ENETDOWN", "WSAENETUNREACH", "WSAENETDOWN")
_map(HOST_UNREACHABLE, "EHOSTUNREACH", "EHOSTDOWN", "WSAEHOSTUNREACH", "WSAEHOSTDOWN")
_map(TIMED_OUT, "ETIMEDOUT", "WSAETIMEDOUT")
_map(RESET, "ECONNRESET", "ECONNABORTED", "EPIPE", "WSAECONNRESET", "WSAECONNABORTED")
_map(DENIED, "EACCES", "EPERM", "WSAEACCES")
_map(INVALID, "EINVAL", "WSAEINVAL")
_map(TOO_MANY, "EMFILE", "ENFILE", "WSAEMFILE")
_map(ADDRESS_IN_USE, "EADDRINUSE", "WSAEADDRINUSE")
_NOT_FOUND_GAI = {getattr(socket, n) for n in ("EAI_NONAME", "EAI_NODATA") if hasattr(socket, n)}


def code_for(exc):
    """The protocol error code for an exception."""
    if isinstance(exc, NetError):
        return exc.code
    if isinstance(exc, socket.gaierror):
        return NOT_FOUND if exc.errno in _NOT_FOUND_GAI else FAILED
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return TIMED_OUT
    if isinstance(exc, (UnicodeError, ProtocolError)):
        return INVALID
    if isinstance(exc, OSError):
        return _ERRNO_CODES.get(exc.errno, FAILED)
    return FAILED


def message_for(exc):
    if isinstance(exc, NetError):
        return exc.message
    if isinstance(exc, socket.gaierror):
        return "name lookup failed: %s" % (exc.strerror or exc)
    if isinstance(exc, OSError):
        return exc.strerror or type(exc).__name__
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return "timed out"
    return type(exc).__name__


# ---------------------------------------------------------------- addresses


def clean_name(raw):
    """Decode and check a host name from the wire."""
    name = bytes(raw).decode("utf-8")  # UnicodeError if bad
    if not 0 < len(name) <= 253 or not all(c.isprintable() and not c.isspace() for c in name):
        raise ProtocolError("bad host name")
    return name


def parse_address(buf, off):
    """Read an address at buf[off:]. Returns (text, is_name, next offset)."""
    if off >= len(buf):
        raise ProtocolError("address missing")
    kind = buf[off]
    if kind in (4, 6):
        size = 4 if kind == 4 else 16
        raw = buf[off + 1:off + 1 + size]
        if len(raw) != size:
            raise ProtocolError("address too short")
        cls = ipaddress.IPv4Address if kind == 4 else ipaddress.IPv6Address
        return str(cls(bytes(raw))), False, off + 1 + size
    if kind == 0:
        if off + 1 >= len(buf):
            raise ProtocolError("name missing")
        n = buf[off + 1]
        raw = buf[off + 2:off + 2 + n]
        if n == 0 or len(raw) != n:
            raise ProtocolError("bad name length")
        return clean_name(raw), True, off + 2 + n
    raise ProtocolError("unknown address kind")


def pack_address(ip):
    """An IP address (text, maybe with a %scope) as an address on the wire."""
    addr = ipaddress.ip_address(ip.split("%")[0])
    if addr.version == 6 and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return (b"\x04" if addr.version == 4 else b"\x06") + addr.packed


def human_size(n):
    for unit, size in (("GiB", 1 << 30), ("MiB", 1 << 20), ("KiB", 1 << 10)):
        if n >= size:
            return "%g %s" % (round(n / size, 2), unit)
    return "%d bytes" % n


def endpoint(host, port):
    return "[%s]:%d" % (host, port) if ":" in host else "%s:%d" % (host, port)


def error_payload(code, message):
    text = message.encode("utf-8")[:200].decode("utf-8", "ignore")
    return struct.pack("<H", code) + text.encode("utf-8")


# ---------------------------------------------------------------- policy


# Never reached by a relay that refuses private addresses (--no-private, and always with --tickets), besides whatever
# Python's ipaddress does not call global: what is not the public internet, and where clouds keep their metadata
# services (169.254.169.254 and fd00:ec2::254 among the link-local and unique-local ranges; 100.100.100.200 in CGNAT).
REFUSED_NETWORKS = [ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
    "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
    "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
    "::/128", "::1/128", "::/96", "100::/64", "2001:db8::/32", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8")]
# IPv6 that carries an IPv4 address, which is then checked too: NAT64 (its last 32 bits).
NAT64_NETWORKS = [ipaddress.ip_network(n) for n in ("64:ff9b::/96", "64:ff9b:1::/48")]


def embedded_v4(addr):
    """The IPv4 addresses an IPv6 one stands for (mapped, 6to4, Teredo, NAT64), if any."""
    out = []
    if addr.ipv4_mapped is not None:
        out.append(addr.ipv4_mapped)
    if addr.sixtofour is not None:
        out.append(addr.sixtofour)
    if addr.teredo is not None:
        out.extend(addr.teredo)
    if any(addr in n for n in NAT64_NETWORKS):
        out.append(ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF))
    return out


class Policy:
    """What destinations the relay refuses."""

    def __init__(self, no_private, allow_ports, deny_ports, own=()):
        self.no_private = no_private
        self.allow_ports = allow_ports  # a set, or None for any port
        self.deny_ports = deny_ports
        self.own = list(own)            # networks of the machine's own addresses (--own-address), always refused
        self.found = []                 # the machine's own addresses as it reports them (--tickets), also refused

    def check_port(self, port):
        if self.allow_ports is not None:
            if port not in self.allow_ports:
                raise NetError(DENIED, "port %d is not in the allowed list" % port)
        elif port in self.deny_ports:
            raise NetError(DENIED, "port %d is refused by this relay" % port)

    def check_ip(self, ip):
        addr = ipaddress.ip_address(ip.split("%")[0])
        if addr.version == 6 and addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        if self._own(addr):
            raise NetError(DENIED, "this relay's own addresses are refused")
        if not self.no_private:
            return
        for one in [addr] + (embedded_v4(addr) if addr.version == 6 else []):
            if (not one.is_global or one.is_multicast or one.is_unspecified or one.is_reserved
                    or any(one in n for n in REFUSED_NETWORKS if n.version == one.version)):
                raise NetError(DENIED, "private and local addresses are refused by this relay")
            if self._own(one):
                raise NetError(DENIED, "this relay's own addresses are refused")

    def _own(self, addr):
        return addr in self.found or any(addr in n for n in self.own if n.version == addr.version)


def machine_addresses():
    """This machine's own addresses, every interface's, as Linux reports them in /proc (nothing on other systems):
    so a public address left out of --own-address is refused all the same."""
    found = set()
    try:
        with open("/proc/net/fib_trie", encoding="ascii") as f:
            last = None
            for line in f:
                text = line.strip()
                if text.startswith("|-- ") or text.startswith("+-- "):
                    last = text[4:].split()[0]
                elif last is not None and "/32 host LOCAL" in text:
                    try:
                        found.add(ipaddress.ip_address(last))
                    except ValueError:
                        pass
    except OSError:
        pass
    try:
        with open("/proc/net/if_inet6", encoding="ascii") as f:
            for line in f:
                hexa = line.split()[0] if line.strip() else ""
                if len(hexa) == 32:
                    found.add(ipaddress.IPv6Address(bytes.fromhex(hexa)))
    except (OSError, ValueError):
        pass
    return found


# ---------------------------------------------------------------- WebSocket (RFC 6455, server side)


class WsClosed(Exception):
    """The connection is gone or the peer sent a close frame."""


class WsProtocolError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


class Ws:
    """The server end of one WebSocket. Binary messages only; the client must mask."""

    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.lock = asyncio.Lock()
        self.idle = 0
        self.closing = False

    # -- sending

    async def _send(self, opcode, payload):
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
        async with self.lock:
            try:
                self.writer.write(head + payload)
                await self.writer.drain()
            except (OSError, RuntimeError):
                raise WsClosed()

    async def send_binary(self, data):
        await self._send(2, data)

    def backlog(self):
        return self.writer.transport.get_write_buffer_size()

    async def close(self, code=1000, reason=""):
        """Send a close frame (once) and shut the connection."""
        if not self.closing:
            self.closing = True
            try:
                await asyncio.wait_for(self._send(8, struct.pack("!H", code) + reason.encode()[:100]), 2)
            except (WsClosed, asyncio.TimeoutError):
                pass

    # -- receiving

    async def _read(self, n, deadline):
        timeout = FRAME_TIMEOUT if deadline is None else max(0.0, deadline - time.monotonic())
        try:
            return await asyncio.wait_for(self.reader.readexactly(n), timeout)
        except asyncio.TimeoutError:
            if deadline is None:  # the client stopped in the middle of a frame
                raise WsClosed()
            raise  # past the HELLO deadline
        except (asyncio.IncompleteReadError, OSError):
            raise WsClosed()

    async def _read_first(self, deadline):
        """The first two bytes of a frame, pinging a silent client now and then."""
        while True:
            if deadline is not None:
                return await self._read(2, deadline)  # TimeoutError past the deadline
            try:
                return await asyncio.wait_for(self.reader.readexactly(2), IDLE_PING)
            except asyncio.TimeoutError:
                self.idle += 1
                if self.idle > 2:
                    raise WsClosed()
                await self._send(9, b"")
            except (asyncio.IncompleteReadError, OSError):
                raise WsClosed()

    async def _frame(self, deadline):
        head = await self._read_first(deadline)
        self.idle = 0
        fin, rsv, opcode = head[0] & 0x80, head[0] & 0x70, head[0] & 0x0F
        masked, n = head[1] & 0x80, head[1] & 0x7F
        if rsv:
            raise WsProtocolError(1002, "reserved bits set")
        if not masked:
            raise WsProtocolError(1002, "client frames must be masked")
        if opcode not in (0, 1, 2, 8, 9, 10):
            raise WsProtocolError(1002, "unknown opcode")
        if n == 126:
            n = struct.unpack("!H", await self._read(2, deadline))[0]
        elif n == 127:
            n = struct.unpack("!Q", await self._read(8, deadline))[0]
        if opcode >= 8:
            if not fin or n > 125:
                raise WsProtocolError(1002, "bad control frame")
        elif n > MAX_MESSAGE:
            raise WsProtocolError(1009, "message too big")
        mask = await self._read(4, deadline)
        data = await self._read(n, deadline) if n else b""
        if n:  # unmask the whole payload at once with big-integer XOR
            key = (mask * (n // 4 + 1))[:n]
            data = (int.from_bytes(data, "big") ^ int.from_bytes(key, "big")).to_bytes(n, "big")
        return bool(fin), opcode, data

    async def recv(self, deadline=None):
        """The next message (bytes). Answers pings, honours close, joins fragments.

        With a deadline (time.monotonic()), asyncio.TimeoutError is raised once past it."""
        message = bytearray()
        first = None
        while True:
            fin, opcode, data = await self._frame(deadline)
            if opcode == 9:
                await self._send(10, data)
                continue
            if opcode == 10:
                continue
            if opcode == 8:
                if not self.closing:
                    self.closing = True
                    try:
                        await self._send(8, data[:2])
                    except WsClosed:
                        pass
                raise WsClosed()
            if opcode == 0:
                if first is None:
                    raise WsProtocolError(1002, "continuation without a message")
            elif first is not None:
                raise WsProtocolError(1002, "new message inside a fragmented one")
            else:
                first = opcode
            if first == 1:
                raise WsProtocolError(1003, "text messages are not accepted")
            message += data
            if len(message) > MAX_MESSAGE:
                raise WsProtocolError(1009, "message too big")
            if fin:
                return bytes(message)


# ---------------------------------------------------------------- ICMP echo


def icmp_supported(v6=False):
    """Can we make an unprivileged ICMP datagram socket? (Linux where ping_group_range
    allows it, and macOS. Windows: no. Nothing privileged is ever tried.)"""
    if sys.platform == "win32":
        return False
    try:
        fam, proto = (socket.AF_INET6, socket.IPPROTO_ICMPV6) if v6 else (socket.AF_INET, socket.IPPROTO_ICMP)
        socket.socket(fam, socket.SOCK_DGRAM, proto).close()
        return True
    except (OSError, AttributeError):
        return False


def _checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    total = (total >> 16) + (total & 0xFFFF)
    total += total >> 16
    return ~total & 0xFFFF


def _parse_reply(data, ancillary, v6, seq, cookie):
    """Return the reply's time-to-live if this datagram answers our request, else None."""
    ttl = 0
    for level, kind, value in ancillary:  # Linux gives the TTL here ...
        if len(value) >= 4 and (
                (not v6 and level == socket.IPPROTO_IP) or (v6 and level == socket.IPPROTO_IPV6)):
            ttl = struct.unpack("i", value[:4])[0]
    if not v6 and data and data[0] >> 4 == 4 and len(data) >= 20:  # ... macOS leaves the IP header on
        ttl = data[8]
        data = data[(data[0] & 15) * 4:]
    if len(data) < 8 or data[0] != (129 if v6 else 0) or data[1] != 0:
        return None
    if struct.unpack("!H", data[6:8])[0] != seq:
        return None
    if cookie and data[8:8 + len(cookie)] != cookie:
        return None
    return ttl & 0xFF


async def icmp_echo(ip, timeout_ms, seq, size):
    """Send one echo request to ip; return (microseconds, ttl, answering address)."""
    loop = asyncio.get_running_loop()
    v6 = ":" in ip
    if v6:
        sock = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM, socket.IPPROTO_ICMPV6)
    else:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP)
    fd = sock.fileno()
    try:
        sock.setblocking(False)
        try:
            if v6:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RECVHOPLIMIT, 1)
            else:
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_RECVTTL, 1)
        except (OSError, AttributeError):
            pass  # no TTL then
        cookie = os.urandom(8) if size >= 8 else b""
        body = (cookie + bytes(i & 0xFF for i in range(size)))[:size]
        packet = struct.pack("!BBHHH", 128 if v6 else 8, 0, 0, secrets.randbits(16), seq) + body
        if not v6:  # the kernel fills in the identifier and, for IPv6, the checksum
            packet = packet[:2] + struct.pack("!H", _checksum(packet)) + packet[4:]
        result = loop.create_future()

        def on_readable():
            while not result.done():
                try:
                    data, ancillary, _, addr = sock.recvmsg(65535, 512)
                except (BlockingIOError, InterruptedError):
                    return
                except OSError as exc:
                    result.set_exception(exc)
                    return
                now = time.perf_counter()
                ttl = _parse_reply(data, ancillary, v6, seq, cookie)
                if ttl is not None:
                    result.set_result((int((now - start) * 1e6), ttl, addr[0]))

        loop.add_reader(fd, on_readable)
        try:
            start = time.perf_counter()
            sock.sendto(packet, (ip, 0))
            try:
                return await asyncio.wait_for(result, max(timeout_ms, 1) / 1000.0)
            except asyncio.TimeoutError:
                raise NetError(TIMED_OUT, "no reply")
        finally:
            loop.remove_reader(fd)
    finally:
        sock.close()


# ---------------------------------------------------------------- streams


class Stream:
    """One open (or opening) connection, TCP or UDP. A stream's number belongs to OSSys."""

    kind = "?"

    def __init__(self, session, sid, desc):
        self.session = session
        self.sid = sid
        self.desc = desc  # for the log: the destination, or the local port
        self.dest = desc  # for the gate's log (--tickets): where it goes, a name with the address it reached
        self.tasks = []
        self.tx = 0  # bytes from OSSys to the network
        self.rx = 0  # bytes from the network to OSSys
        self.reported = False  # its opening was reported to the gate, so its closing will be
        self.started = time.monotonic()

    def moved(self, rx=0, tx=0):
        """Bytes went through: counted for the stream, and against its account's day (--tickets)."""
        self.rx += rx
        self.tx += tx
        if self.session.account is not None:
            self.session.server.count(self.session.account, rx, tx)

    def stop(self):
        """Cancel the stream's tasks and close its socket. Safe to call twice."""
        me = asyncio.current_task()
        for task in self.tasks:
            if task is not me:
                task.cancel()
        self.tasks = []


class TcpStream(Stream):
    kind = "tcp"

    def __init__(self, session, sid, desc):
        Stream.__init__(self, session, sid, desc)
        self.opened = False
        self.reader = self.writer = None
        self.queue = asyncio.Queue()  # bytes for the socket; None means half-close
        self.out_credit = INITIAL_CREDIT  # what we may still send to OSSys
        self.in_credit = INITIAL_CREDIT   # what OSSys may still send to us
        self.owed = 0                     # written to the socket, not yet credited back
        self.credit_event = asyncio.Event()
        self.shut = False

    def stop(self):
        Stream.stop(self)
        if self.writer is not None:
            self.writer.close()

    async def open(self, host, is_name, port):
        s = self.session
        sock = None
        try:
            s.policy.check_port(port)
            targets = await s.targets(host, is_name, 0)
            sock = await self._connect(targets, port)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if is_name:
                self.dest = "%s (%s)" % (self.desc, sock.getpeername()[0])
            self.reader, self.writer = await asyncio.open_connection(sock=sock)
            sock = None
            name = self.writer.get_extra_info("sockname")
            await s.send(OPENED, self.sid, struct.pack("<H", name[1]) + pack_address(name[0]))
            self.opened = True
            s.report_open(self)
            log.info("tcp open  %s (stream %d)", self.desc, self.sid)
            self.tasks = [s.spawn(self._read_loop()), s.spawn(self._write_loop())]
        except asyncio.CancelledError:
            if sock is not None:
                sock.close()
            raise
        except WsClosed:
            raise
        except Exception as exc:
            if sock is not None:
                sock.close()
            s.streams.pop(self.sid, None)
            log.info("tcp fail  %s: %s", self.desc, message_for(exc))
            s.report_refused(self, exc)
            await s.error(self.sid, code_for(exc), message_for(exc))

    async def _connect(self, targets, port):
        loop = asyncio.get_running_loop()
        last = NetError(HOST_UNREACHABLE, "no address to connect to")
        for family, ip in targets:
            sock = socket.socket(family, socket.SOCK_STREAM)
            sock.setblocking(False)
            try:
                await asyncio.wait_for(loop.sock_connect(sock, (ip, port)), CONNECT_TIMEOUT)
                return sock
            except (OSError, asyncio.TimeoutError) as exc:
                sock.close()
                last = exc
        raise last

    async def _read_loop(self):
        """Network to OSSys, never beyond the credit OSSys has given."""
        s = self.session
        try:
            while True:
                while self.out_credit <= 0:
                    self.credit_event.clear()
                    await self.credit_event.wait()
                data = await self.reader.read(min(self.out_credit, MAX_PAYLOAD))
                if not data:
                    await s.send(EOF, self.sid)
                    return
                self.out_credit -= len(data)
                self.moved(rx=len(data))
                await s.send(R_DATA, self.sid, data)
        except OSError as exc:
            await s.end_stream(self, code_for(exc))

    async def _write_loop(self):
        """OSSys to network; credit goes back once the bytes have been handed to the OS."""
        s = self.session
        try:
            while True:
                item = await self.queue.get()
                if item is None:
                    if self.writer.can_write_eof():
                        self.writer.write_eof()
                    return
                self.writer.write(item)
                await self.writer.drain()
                self.moved(tx=len(item))
                self.owed += len(item)
                if self.owed >= CREDIT_STEP:
                    grant, self.owed = self.owed, 0
                    self.in_credit += grant
                    await s.send(R_CREDIT, self.sid, struct.pack("<I", grant))
        except OSError as exc:
            await s.end_stream(self, code_for(exc))

    def from_ossys(self, data):
        """DATA from ossys. Returns False if it breaks the rules."""
        if not self.opened or self.shut or len(data) > self.in_credit:
            return False
        self.in_credit -= len(data)
        self.queue.put_nowait(data)
        return True


class UdpStream(Stream):
    kind = "udp"

    def __init__(self, session, sid, desc, sock, family):
        Stream.__init__(self, session, sid, desc)
        self.sock = sock
        self.family = family
        self.transport = None
        # Bounded by bytes, not datagrams: a burst (a TCP window inside a WireGuard tunnel is some 185 packets) is held.
        self.queue = asyncio.Queue()
        self.queued = 0      # bytes held in the queue, UDP_OVERHEAD for each datagram among them
        self.dropped = 0     # datagrams dropped for want of room, here or in the WebSocket to OSSys
        self.dests = []      # the first few destinations datagrams went to, for the gate's log (--tickets)
        self.more = 0        # and how many others
        self.refused = set()  # destinations refused, each reported once
        # The site's relay (--tickets) hears a datagram only from an address and port this stream has sent to, as a NAT
        # does, so nothing outside reaches in: (packed address, port) -> when last used, at most UDP_PEERS of them.
        self.peers = collections.OrderedDict() if session.cfg.tickets else None
        self.unasked = 0     # datagrams dropped for coming from anywhere else

    def heard(self, ip, port):
        """--tickets: may a datagram from ip, port go to OSSys? Refreshes the peer if so."""
        try:
            key = (socket.inet_pton(socket.AF_INET if self.family == 4 else socket.AF_INET6, ip), port)
        except OSError:
            return False
        when = self.peers.get(key)
        now = time.monotonic()
        if when is None or now - when > UDP_PEER_AGE:
            self.unasked += 1
            return False
        self.peers[key] = now
        self.peers.move_to_end(key)
        return True

    def went_to(self, ip, port):
        if self.peers is not None:
            try:
                key = (socket.inet_pton(socket.AF_INET if self.family == 4 else socket.AF_INET6, ip), port)
            except OSError:
                key = None  # (a scoped address, which the site's policy has refused already)
            if key is not None:
                self.peers[key] = time.monotonic()
                self.peers.move_to_end(key)
                if len(self.peers) > UDP_PEERS:
                    self.peers.popitem(last=False)
        where = endpoint(ip, port)
        if where in self.dests:
            return
        if len(self.dests) < 8:
            self.dests.append(where)
            self.dest = ", ".join(self.dests) + (" and %d more" % self.more if self.more else "")
        else:
            self.more += 1
            self.dest = ", ".join(self.dests) + " and %d more" % self.more

    def stop(self):
        Stream.stop(self)
        if self.transport is not None:
            self.transport.close()
        else:
            self.sock.close()

    async def start(self):
        loop = asyncio.get_running_loop()
        stream = self

        class Receiver(asyncio.DatagramProtocol):
            def datagram_received(self, data, addr):
                if stream.peers is not None and not stream.heard(addr[0], addr[1]):
                    return  # (--tickets) from no one this stream sent to: dropped, counted
                size = len(data) + UDP_OVERHEAD
                if stream.queued + size > UDP_QUEUE:
                    stream.dropped += 1  # datagrams have no credit: drop
                    return
                stream.queued += size
                stream.queue.put_nowait((data, addr[0], addr[1]))

        self.transport, _ = await loop.create_datagram_endpoint(Receiver, sock=self.sock)
        self.tasks = [self.session.spawn(self._read_loop())]

    async def _read_loop(self):
        s = self.session
        while True:
            data, host, port = await self.queue.get()
            self.queued -= len(data) + UDP_OVERHEAD
            payload = struct.pack("<H", port) + pack_address(host) + data
            if len(payload) > MAX_PAYLOAD or s.ws.backlog() > WS_BACKLOG:
                self.dropped += 1
                continue
            self.moved(rx=len(data))
            await s.send(R_DATA, self.sid, payload)

    async def send_to(self, host, is_name, port, data):
        s = self.session
        try:
            s.policy.check_port(port)
            family = socket.AF_INET if self.family == 4 else socket.AF_INET6
            for fam, ip in await s.targets(host, is_name, self.family):
                if fam == family:
                    self.transport.sendto(data, (ip, port))
                    self.went_to(ip, port)
                    self.moved(tx=len(data))
                    return
            raise NetError(INVALID, "address family does not match the socket")
        except WsClosed:
            raise
        except Exception as exc:
            where = endpoint(host, port)
            if where not in self.refused and len(self.refused) < 64:
                self.refused.add(where)
                s.report_refused(self, exc, where)
            await s.error(self.sid, code_for(exc), message_for(exc))


# ---------------------------------------------------------------- WebSockets for OSSys's programs (client side)


_TOKEN = frozenset("!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
_HANDSHAKE_HEADERS = {"host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version",
                      "sec-websocket-extensions", "sec-websocket-protocol", "sec-websocket-accept",
                      "content-length", "transfer-encoding"}


def _token(text):
    return isinstance(text, str) and text != "" and all(c in _TOKEN for c in text)


def _mask(data):
    """A client's frame payload, masked (RFC 6455 5.3), with its key in front."""
    key = os.urandom(4)
    n = len(data)
    if not n:
        return key
    k = (key * (n // 4 + 1))[:n]
    return key + (int.from_bytes(data, "big") ^ int.from_bytes(k, "big")).to_bytes(n, "big")


class WsStream(Stream):
    """A WebSocket this relay opens for one of OSSys's programs, as a client. Its messages go to
    OSSys in pieces (DATA, a flag byte first) under the same credit as a TCP stream's bytes, read from the server
    only as fast as credit allows; what OSSys sends goes to the server as fragments, piece by piece."""

    kind = "ws"

    def __init__(self, session, sid, desc):
        Stream.__init__(self, session, sid, desc)
        self.opened = False
        self.reader = self.writer = None
        self.lock = asyncio.Lock()        # one frame at a time to the server
        self.queue = asyncio.Queue()      # pieces from OSSys, in order
        self.out_credit = INITIAL_CREDIT
        self.in_credit = INITIAL_CREDIT
        self.owed = 0
        self.credit_event = asyncio.Event()
        self.sending = False              # inside a message being sent in pieces
        self.closing = False              # a close frame has been sent
        self.finished = False             # WS_CLOSED has been sent

    def stop(self):
        Stream.stop(self)
        if self.writer is not None:
            self.writer.close()

    async def open(self, url, protocols, headers):
        s = self.session
        sock = None
        try:
            parts = urllib.parse.urlsplit(url)
            if parts.scheme not in ("ws", "wss") or not parts.hostname or parts.fragment:
                raise NetError(INVALID, "not a ws: or wss: URL")
            secure = parts.scheme == "wss"
            host = parts.hostname
            port = parts.port or (443 if secure else 80)
            s.policy.check_port(port)
            try:
                ipaddress.ip_address(host)
                is_name = False
            except ValueError:
                is_name = True
            targets = await s.targets(host, is_name, 0)
            sock = await TcpStream._connect(self, targets, port)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.dest = "%s (%s)" % (self.desc, sock.getpeername()[0])
            ctx = ssl.create_default_context() if secure else None
            self.reader, self.writer = await asyncio.wait_for(asyncio.open_connection(
                sock=sock, ssl=ctx, server_hostname=host if secure else None, limit=WS_HANDSHAKE_LIMIT), CONNECT_TIMEOUT)
            sock = None
            chosen = await asyncio.wait_for(self._handshake(parts, host, port, secure, protocols, headers), CONNECT_TIMEOUT)
            await s.send(WS_OPENED, self.sid, json.dumps({"protocol": chosen, "extensions": ""}).encode())
            self.opened = True
            s.report_open(self)
            log.info("ws open   %s (stream %d)", self.desc, self.sid)
            self.tasks = [s.spawn(self._read_loop()), s.spawn(self._write_loop())]
        except asyncio.CancelledError:
            if sock is not None:
                sock.close()
            raise
        except WsClosed:
            raise
        except Exception as exc:
            if sock is not None:
                sock.close()
            if self.writer is not None:
                self.writer.close()
            s.streams.pop(self.sid, None)
            if isinstance(exc, ssl.SSLError):
                exc = NetError(FAILED, "TLS: %s" % (exc.reason or exc))
            log.info("ws fail   %s: %s", self.desc, message_for(exc))
            s.report_refused(self, exc)
            await s.error(self.sid, code_for(exc), message_for(exc))

    async def _handshake(self, parts, host, port, secure, protocols, headers):
        key = base64.b64encode(os.urandom(16)).decode()
        target = (parts.path or "/") + ("?" + parts.query if parts.query else "")
        default = 443 if secure else 80
        hosted = ("[%s]" % host if ":" in host else host) + ("" if port == default else ":%d" % port)
        lines = ["GET %s HTTP/1.1" % target, "Host: " + hosted, "Upgrade: websocket", "Connection: Upgrade",
                 "Sec-WebSocket-Key: " + key, "Sec-WebSocket-Version: 13"]
        if protocols:
            lines.append("Sec-WebSocket-Protocol: " + ", ".join(protocols))
        for name, value in headers:
            lines.append("%s: %s" % (name, value))
        self.writer.write(("\r\n".join(lines) + "\r\n\r\n").encode("utf-8"))
        await self.writer.drain()
        try:
            head = await self.reader.readuntil(b"\r\n\r\n")
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            raise NetError(RESET, "the server's answer to the opening handshake was cut short or too long")
        status, *fields = head.decode("latin-1").split("\r\n")
        got = {}
        for field in fields:
            if ":" in field:
                name, value = field.split(":", 1)
                got.setdefault(name.strip().lower(), []).append(value.strip())
        words = status.split(" ", 2)
        if len(words) < 2 or words[1] != "101":
            raise NetError(REFUSED, "the server did not take the WebSocket: %s" % status.strip()[:100])
        one = lambda name: ", ".join(got.get(name, []))  # noqa: E731
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        if one("upgrade").lower() != "websocket" or "upgrade" not in one("connection").lower() or one("sec-websocket-accept") != accept:
            raise NetError(REFUSED, "the server's answer is not a WebSocket's")
        if one("sec-websocket-extensions"):
            raise NetError(REFUSED, "the server chose an extension that was not offered")
        chosen = one("sec-websocket-protocol")
        if chosen and chosen not in protocols:
            raise NetError(REFUSED, "the server chose a subprotocol that was not offered (%s)" % chosen[:50])
        return chosen

    async def _frame_out(self, opcode, payload, fin=True):
        async with self.lock:
            n = len(payload)
            first = (0x80 if fin else 0) | opcode
            if n < 126:
                head = struct.pack("!BB", first, 0x80 | n)
            elif n < 65536:
                head = struct.pack("!BBH", first, 0x80 | 126, n)
            else:
                head = struct.pack("!BBQ", first, 0x80 | 127, n)
            self.writer.write(head + _mask(payload))
            await self.writer.drain()

    async def _finish(self, code, reason, clean):
        """The WebSocket has ended: WS_CLOSED, then CLOSED, after every piece before it."""
        if self.finished:
            return
        self.finished = True
        s = self.session
        if s.streams.get(self.sid) is self:
            reason = reason.encode("utf-8", "replace")[:123]
            await s.send(WS_CLOSED, self.sid, struct.pack("<HB", code, 1 if clean else 0) + reason)
            await s.end_stream(self, 0)

    async def _read_exactly(self, n):
        try:
            return await self.reader.readexactly(n)
        except (asyncio.IncompleteReadError, OSError):
            raise WsClosed()

    async def _read_loop(self):
        """The server to OSSys, never beyond the credit OSSys has given."""
        s = self.session
        message, binary = None, False   # size so far, and the kind, of the message coming in
        try:
            while True:
                head = await self._read_exactly(2)
                fin, rsv, opcode = head[0] & 0x80, head[0] & 0x70, head[0] & 0x0F
                masked, n = head[1] & 0x80, head[1] & 0x7F
                if n == 126:
                    n = struct.unpack("!H", await self._read_exactly(2))[0]
                elif n == 127:
                    n = struct.unpack("!Q", await self._read_exactly(8))[0]
                if rsv or masked or opcode not in (0, 1, 2, 8, 9, 10) or (opcode >= 8 and (not fin or n > 125)):
                    return await self._fail(1002, "the server broke the WebSocket protocol")
                if opcode >= 8:
                    data = await self._read_exactly(n) if n else b""
                    if opcode == 9:
                        await self._frame_out(10, data)
                    elif opcode == 8:
                        code = struct.unpack("!H", data[:2])[0] if len(data) >= 2 else 1005
                        reason = data[2:].decode("utf-8", "replace")
                        if not self.closing:
                            self.closing = True
                            try:
                                await self._frame_out(8, data[:2])
                            except OSError:
                                pass
                        return await self._finish(code, reason, True)
                    continue
                if opcode == 0:
                    if message is None:
                        return await self._fail(1002, "the server sent a continuation with no message")
                elif message is not None:
                    return await self._fail(1002, "the server began a message inside another")
                else:
                    message, binary = 0, opcode == 2
                message += n
                if message > WS_MESSAGE_LIMIT:
                    return await self._fail(1009, "a message from the server is larger than 16 MiB")
                left = n
                while True:  # the frame's payload, as credit allows, in pieces that fit a frame of ours
                    while self.out_credit < 2 and not (left == 0 and self.out_credit >= 1):
                        self.credit_event.clear()
                        await self.credit_event.wait()
                    take = min(left, self.out_credit - 1, MAX_PAYLOAD - 1)
                    data = await self._read_exactly(take) if take else b""
                    left -= take
                    last = left == 0 and bool(fin)
                    flags = (WS_BINARY if binary else 0) | (0 if last else WS_MORE)
                    if take or last:
                        self.out_credit -= 1 + take
                        self.moved(rx=take)
                        await s.send(R_DATA, self.sid, bytes([flags]) + data)
                    if left == 0:
                        break
                if fin:
                    message = None
        except WsClosed:
            await self._finish(1006, "", False)
        except OSError:
            await self._finish(1006, "", False)

    async def _fail(self, code, why):
        log.info("ws fail   %s: %s", self.desc, why)
        if not self.closing:
            self.closing = True
            try:
                await self._frame_out(8, struct.pack("!H", code) + why.encode()[:100])
            except OSError:
                pass
        await self._finish(code, why, False)

    async def _write_loop(self):
        """OSSys to the server: each piece a frame (a fragment of its message); credit back once written."""
        s = self.session
        try:
            while True:
                item = await self.queue.get()
                if item[0] is None:  # a close from OSSys
                    _, code, reason = item
                    if not self.closing:
                        self.closing = True
                        await self._frame_out(8, struct.pack("!H", code) + reason[:123])
                        s.spawn(self._close_wait())
                    continue
                flags, data, size = item
                if self.closing:
                    continue
                opcode = 0 if self.sending else (2 if flags & WS_BINARY else 1)
                more = bool(flags & WS_MORE)
                await self._frame_out(opcode, data, fin=not more)
                self.sending = more
                self.moved(tx=len(data))
                self.owed += size
                if self.owed >= CREDIT_STEP or self.in_credit < CREDIT_STEP:
                    grant, self.owed = self.owed, 0
                    self.in_credit += grant
                    await s.send(R_CREDIT, self.sid, struct.pack("<I", grant))
        except OSError:
            await self._finish(1006, "", False)

    async def _close_wait(self):
        await asyncio.sleep(WS_CLOSE_WAIT)
        await self._finish(1006, "the server did not answer the close", False)

    def from_ossys(self, data):
        """DATA from OSSys. Returns False if it breaks the rules."""
        if not self.opened or not data or len(data) > self.in_credit:
            return False
        self.in_credit -= len(data)
        self.queue.put_nowait((data[0], bytes(data[1:]), len(data)))
        return True


# ---------------------------------------------------------------- one WebSocket session


class Session:
    """What one authenticated (or authenticating) WebSocket may do."""

    def __init__(self, server, ws, number, peer):
        self.server = server
        self.cfg = server.cfg
        self.policy = server.policy
        self.ws = ws
        self.number = number
        self.peer = peer
        # The client's address: the connection's, or (behind the site's web server, --trust-forwarded) what it says.
        self.ip = getattr(ws, "client_ip", None) or peer.rsplit(":", 1)[0]
        self.streams = {}   # stream number -> Stream
        self.requests = {}  # request number -> Task (RESOLVE, ECHO)
        self.tasks = set()
        self.authed = False
        self.account = None  # whose ticket opened it (--tickets)
        self.ending = False

    # -- the gate's reports (--tickets): what each connection was, for its log

    def _report(self, kind, stream, **more):
        if self.account is None or self.server.reporter is None:
            return
        record = {"t": kind, "u": self.account.uid, "l": self.account.login, "ip": self.ip,
                  "proto": stream.kind, "dest": stream.dest[:300]}
        record.update(more)
        self.server.reporter.put(record)

    def report_open(self, stream):
        if self.account is not None:
            stream.reported = True
            stream.started = time.monotonic()
            self.account.pend_conns += 1
        self._report("open", stream)

    def report_refused(self, stream, exc, dest=None):
        """A destination refused by the policy (only those: a failure to connect is the network's business)."""
        if code_for(exc) == DENIED:
            self._report("refused", stream, why=message_for(exc)[:200], **({"dest": dest[:300]} if dest else {}))

    def report_close(self, stream):
        if stream.reported:
            self._report("close", stream, **{"in": stream.rx, "out": stream.tx, "secs": int(time.monotonic() - stream.started)})
            self.server.flush(self.account)

    async def end(self, code, message):
        """Ends the whole session from outside (an account dropped or over its day's bytes), saying why."""
        if self.ending:
            return
        self.ending = True
        log.info("session %d: ended: %s", self.number, message)
        try:
            await self.error(0, code, message)
            await self.ws.close(1008, message)
        except WsClosed:
            pass
        self.ws.writer.close()

    # -- sending

    async def send(self, op, sid, payload=b""):
        await self.ws.send_binary(struct.pack("<BI", op, sid) + payload)

    async def error(self, sid, code, message):
        """A request failed. Never closes a stream that is open."""
        await self.send(ERROR, sid, error_payload(code, message))

    async def end_stream(self, stream, code):
        """Close a stream on the relay's own account: tell OSSys with CLOSED."""
        if self.streams.get(stream.sid) is stream:
            self.finish(stream, "closed by %s" % ("network" if code else "peer"))
            await self.send(CLOSED, stream.sid, struct.pack("<H", code))

    def finish(self, stream, why):
        del self.streams[stream.sid]
        stream.stop()
        log.info("%s close %s sent=%d received=%d%s%s (%s)", stream.kind, stream.desc, stream.tx, stream.rx,
                 " dropped-unasked=%d" % stream.unasked if getattr(stream, "unasked", 0) else "",
                 " dropped-full=%d" % stream.dropped if getattr(stream, "dropped", 0) else "", why)
        self.report_close(stream)

    def spawn(self, coro):
        """Run a coroutine as a task that belongs to this session."""
        task = asyncio.ensure_future(self._guard(coro))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def _guard(self, coro):
        try:
            await coro
        except (asyncio.CancelledError, WsClosed):
            pass
        except Exception:
            log.exception("internal error in session %d", self.number)

    # -- name resolution

    async def targets(self, host, is_name, family):
        """Addresses to try for a destination: [(socket family, ip text)], policy applied."""
        if not is_name:
            found = [(socket.AF_INET6 if ":" in host else socket.AF_INET, host)]
        else:
            fam = {0: 0, 4: socket.AF_INET, 6: socket.AF_INET6}[family]
            infos = await asyncio.wait_for(
                asyncio.get_running_loop().getaddrinfo(host, None, family=fam, type=socket.SOCK_STREAM),
                RESOLVE_TIMEOUT)
            found = []
            for fam_, _, _, _, sockaddr in infos:
                if (fam_, sockaddr[0]) not in found:
                    found.append((fam_, sockaddr[0]))
        allowed, refused = [], None
        for fam_, ip in found:
            try:
                self.policy.check_ip(ip)
                allowed.append((fam_, ip))
            except NetError as exc:
                refused = exc
        if not allowed and refused:
            raise refused
        return allowed

    # -- the connection's life

    async def run(self):
        log.info("session %d: connected from %s", self.number, self.peer)
        try:
            await self.authenticate()
            while True:
                await self.handle(await self.ws.recv())
        except Fatal as exc:
            await self._fatal(exc.code, exc.message, exc.ws_code)
        except WsProtocolError as exc:
            await self._fatal(INVALID, exc.message, exc.code)
        except (WsClosed, OSError):
            pass
        finally:
            for stream in list(self.streams.values()):
                self.finish(stream, "client went away")
            for task in list(self.tasks):
                task.cancel()
            if self.account is not None:
                self.account.sessions.discard(self)
                self.server.flush(self.account)
            log.info("session %d: closed", self.number)

    async def _fatal(self, code, message, ws_code):
        log.warning("session %d: %s", self.number, message)
        try:
            await self.error(0, code, message)
            await self.ws.close(ws_code, message)
        except WsClosed:
            pass

    async def authenticate(self):
        try:
            msg = await self.ws.recv(time.monotonic() + HELLO_DEADLINE)
        except asyncio.TimeoutError:
            self.server.suspect(self.ip, "no HELLO")
            raise Fatal(AUTH, "no HELLO within %g seconds" % HELLO_DEADLINE, 1008)
        if len(msg) < 6 or msg[0] != HELLO:
            self.server.suspect(self.ip, "first message not HELLO")
            raise Fatal(INVALID, "the first message must be HELLO")
        if self.server.ticket_key is not None:
            return await self._ticket(bytes(msg[6:]), msg[5])
        if not hmac.compare_digest(msg[6:], self.server.token):
            self.server.suspect(self.ip, "wrong token")
            await asyncio.sleep(AUTH_FAIL_DELAY)
            raise Fatal(AUTH, "wrong token", 1008)
        if msg[5] != PROTOCOL_VERSION:
            raise Fatal(UNSUPPORTED, "protocol version %d is not supported" % msg[5])
        self.authed = True
        self.server.shown(self.ws)
        welcome = {"version": PROTOCOL_VERSION, "name": NAME, "features": self.server.features}
        await self.send(WELCOME, 0, json.dumps(welcome).encode())
        log.info("session %d: paired", self.number)

    async def _ticket(self, token, version):
        """HELLO on the site's relay (--tickets): a ticket the gate signed, and the account's limits."""
        server = self.server
        try:
            ticket = read_ticket(server.ticket_key, token, now_ms())
        except TicketError as exc:
            server.report_hello(self.ip, None, str(exc))
            server.suspect(self.ip, "ticket refused")
            await asyncio.sleep(AUTH_FAIL_DELAY)
            raise Fatal(AUTH, "the ticket is not good (%s): sign in to OSSys again" % exc, 1008)
        if version != PROTOCOL_VERSION:
            raise Fatal(UNSUPPORTED, "protocol version %d is not supported" % version)
        account = server.account_for(ticket)
        why = server.admit(account, ticket)
        if why is not None:
            server.report_hello(self.ip, account, why)
            raise Fatal(DENIED, why, 1008)
        self.account = account
        account.sessions.add(self)
        self.authed = True
        server.shown(self.ws)
        welcome = {"version": PROTOCOL_VERSION, "name": NAME, "features": server.features,
                   "limits": {"connections": account.conns, "bytes-day": account.bytes_day, "used-today": account.used}}
        await self.send(WELCOME, 0, json.dumps(welcome).encode())
        log.info("session %d: %s (%s), by ticket", self.number, account.login, self.ip)

    async def handle(self, msg):
        if len(msg) < 5:
            raise Fatal(INVALID, "frame too short")
        op, sid = struct.unpack_from("<BI", msg)
        payload = msg[5:]
        handler = {
            OPEN_TCP: self.on_open_tcp, OPEN_UDP: self.on_open_udp, DATA: self.on_data,
            CLOSE: self.on_close, SHUTDOWN: self.on_shutdown, CREDIT: self.on_credit,
            RESOLVE: self.on_resolve, ECHO: self.on_echo, OPEN_WS: self.on_open_ws, WS_CLOSE: self.on_ws_close,
        }.get(op)
        if op == HELLO:
            raise Fatal(INVALID, "HELLO sent twice")
        if handler is None:
            await self.error(sid, INVALID, "unknown operation 0x%02x" % op)
        elif sid == 0:
            raise Fatal(INVALID, "stream number 0 is not a stream")
        else:
            await handler(sid, payload)

    # -- handlers; each gets the stream (or request) number and the payload

    def _free(self, sid):
        return sid not in self.streams and sid not in self.requests

    async def _over_limit(self, sid):
        """With --tickets: refuses a connection beyond the account's number at once (all its sessions together)."""
        a = self.account
        if a is None or a.streams() < a.conns:
            return False
        await self.error(sid, TOO_MANY, "this account may have %d connections at once through this relay" % a.conns)
        return True

    async def on_open_tcp(self, sid, p):
        if not self._free(sid):
            return await self.error(sid, INVALID, "stream number in use")
        try:
            (port,) = struct.unpack_from("<H", p)
            host, is_name, end = parse_address(p, 2)
            if end != len(p):
                raise ProtocolError("trailing bytes")
        except (struct.error, ProtocolError, UnicodeError) as exc:
            return await self.error(sid, INVALID, "bad OPEN_TCP: %s" % exc)
        if len(self.streams) >= self.cfg.max_streams:
            return await self.error(sid, TOO_MANY, "too many streams")
        if await self._over_limit(sid):
            return
        stream = TcpStream(self, sid, endpoint(host, port))
        self.streams[sid] = stream
        stream.tasks = [self.spawn(stream.open(host, is_name, port))]

    async def on_open_ws(self, sid, p):
        if not self._free(sid):
            return await self.error(sid, INVALID, "stream number in use")
        try:
            ask = json.loads(bytes(p).decode("utf-8"))
            url, protocols, headers = ask["url"], ask.get("protocols", []), ask.get("headers", [])
            if not isinstance(url, str) or not isinstance(protocols, list) or not isinstance(headers, list):
                raise ProtocolError("bad OPEN_WS")
            if not all(_token(x) for x in protocols) or len(set(protocols)) != len(protocols):
                raise ProtocolError("bad subprotocol")
            headers = [(str(n), str(v)) for n, v in headers]
            if any(not _token(n) or n.lower() in _HANDSHAKE_HEADERS or any(c in v for c in "\r\n\0") for n, v in headers):
                raise ProtocolError("a header that may not be set")
        except (ValueError, KeyError, TypeError, ProtocolError, UnicodeError) as exc:
            return await self.error(sid, INVALID, "bad OPEN_WS: %s" % exc)
        if len(self.streams) >= self.cfg.max_streams:
            return await self.error(sid, TOO_MANY, "too many streams")
        if await self._over_limit(sid):
            return
        stream = WsStream(self, sid, url.split("?")[0][:200])
        self.streams[sid] = stream
        stream.tasks = [self.spawn(stream.open(url, protocols, headers))]

    async def on_ws_close(self, sid, p):
        stream = self.streams.get(sid)
        if not isinstance(stream, WsStream) or not stream.opened or len(p) < 2:
            return await self.error(sid, INVALID, "WS_CLOSE needs an open WebSocket stream, a code and a reason")
        stream.queue.put_nowait((None, struct.unpack_from("<H", p)[0], bytes(p[2:])))

    async def on_open_udp(self, sid, p):
        if not self._free(sid):
            return await self.error(sid, INVALID, "stream number in use")
        if len(p) != 3 or p[2] not in (4, 6):
            return await self.error(sid, INVALID, "bad OPEN_UDP")
        if len(self.streams) >= self.cfg.max_streams:
            return await self.error(sid, TOO_MANY, "too many streams")
        if await self._over_limit(sid):
            return
        (port,), family = struct.unpack_from("<H", p), p[2]
        if self.cfg.tickets:
            port = 0  # the site's relay: never a port the account chooses (OPENED says which it got)
        sock = socket.socket(socket.AF_INET if family == 4 else socket.AF_INET6, socket.SOCK_DGRAM)
        try:
            sock.setblocking(False)
            if family == 6:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            sock.bind(("0.0.0.0" if family == 4 else "::", port))
            local = sock.getsockname()
            stream = UdpStream(self, sid, "udp/%d" % local[1], sock, family)
            self.streams[sid] = stream
            await stream.start()
        except OSError as exc:
            sock.close()
            self.streams.pop(sid, None)
            return await self.error(sid, code_for(exc), message_for(exc))
        await self.send(OPENED, sid, struct.pack("<H", local[1]) + (b"\x04" if family == 4 else b"\x06") + bytes(4 if family == 4 else 16))
        self.report_open(stream)
        log.info("udp open  %s (stream %d)", stream.desc, sid)

    async def on_data(self, sid, p):
        stream = self.streams.get(sid)
        if stream is None:
            return await self.error(sid, INVALID, "no such stream")
        if isinstance(stream, (TcpStream, WsStream)):
            if not stream.from_ossys(p):
                await self.end_stream(stream, INVALID)
            return
        try:
            (port,) = struct.unpack_from("<H", p)
            host, is_name, end = parse_address(p, 2)
        except (struct.error, ProtocolError, UnicodeError) as exc:
            return await self.error(sid, INVALID, "bad datagram header: %s" % exc)
        datagram = p[end:]
        if not is_name:
            await stream.send_to(host, False, port, datagram)  # no waiting: stays in order
        else:
            self.spawn(stream.send_to(host, True, port, datagram))  # lookup may take a while

    async def on_close(self, sid, p):
        stream = self.streams.get(sid)
        if stream is not None:  # a stream already gone is ignored: CLOSED was sent when it went
            self.finish(stream, "closed by OSSys")
            await self.send(CLOSED, sid, struct.pack("<H", 0))

    async def on_shutdown(self, sid, p):
        stream = self.streams.get(sid)
        if not isinstance(stream, TcpStream) or not stream.opened or stream.shut:
            return await self.error(sid, INVALID, "SHUTDOWN needs an open TCP stream, once")
        stream.shut = True
        stream.queue.put_nowait(None)

    async def on_credit(self, sid, p):
        stream = self.streams.get(sid)
        if not isinstance(stream, (TcpStream, WsStream)) or len(p) != 4:
            return await self.error(sid, INVALID, "CREDIT needs a TCP or WebSocket stream and a u32")
        stream.out_credit = min(stream.out_credit + struct.unpack("<I", p)[0], 1 << 32)
        stream.credit_event.set()

    def _request(self, sid, coro_fn):
        """Start a RESOLVE or ECHO; its number must be free."""
        if not self._free(sid):
            return self.error(sid, INVALID, "request number in use")
        if len(self.requests) >= MAX_REQUESTS:
            return self.error(sid, TOO_MANY, "too many requests in progress")

        async def run():
            try:
                await coro_fn()
            except WsClosed:
                raise
            except Exception as exc:
                await self.error(sid, code_for(exc), message_for(exc))
            finally:
                self.requests.pop(sid, None)

        self.requests[sid] = self.spawn(run())

    async def on_resolve(self, sid, p):
        try:
            if len(p) < 2 or p[0] not in (0, 4, 6):
                raise ProtocolError("bad RESOLVE")
            family, name = p[0], clean_name(p[1:])
        except (ProtocolError, UnicodeError) as exc:
            return await self.error(sid, INVALID, str(exc))

        async def work():
            addrs = (await self.targets(name, True, family))[:255]
            if not addrs:
                raise NetError(NOT_FOUND, "no addresses")
            await self.send(RESOLVED, sid, bytes([len(addrs)]) + b"".join(pack_address(ip) for _, ip in addrs))

        res = self._request(sid, work)
        if res is not None:
            await res

    async def on_echo(self, sid, p):
        try:
            host, is_name, end = parse_address(p, 0)
            timeout_ms, seq, size = struct.unpack("<HHH", p[end:])
        except (struct.error, ProtocolError, UnicodeError) as exc:
            return await self.error(sid, INVALID, "bad ECHO: %s" % exc)

        async def work():
            addrs = await self.targets(host, is_name, 0)
            addrs = [a for a in addrs if icmp_supported(a[0] == socket.AF_INET6)]
            if not addrs:
                raise NetError(UNSUPPORTED, "this computer does not allow unprivileged ping")
            ip = addrs[0][1]
            usec, ttl, who = await icmp_echo(ip, timeout_ms, seq, size)
            log.info("echo      %s seq=%d %d us", ip, seq, usec)
            await self.send(ECHOED, sid, struct.pack("<IB", min(usec, 0xFFFFFFFF), ttl) + pack_address(who))

        if "icmp" not in self.server.features:
            return await self.error(sid, UNSUPPORTED, "ping is not available on this relay")
        res = self._request(sid, work)
        if res is not None:
            await res


# ---------------------------------------------------------------- the site's relay: tickets, accounts, reports (--tickets)


def now_ms():
    return int(time.time() * 1000)


def utc_day(ms=None):
    return time.strftime("%Y-%m-%d", time.gmtime((now_ms() if ms is None else ms) / 1000))


class TicketError(Exception):
    """A HELLO's token that is not a good ticket (the reason is for the log, and the client)."""


_ID = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_LOGIN = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _whole(v, low=0):
    return isinstance(v, int) and not isinstance(v, bool) and v >= low


def read_ticket(key, token, now):
    """The ticket a HELLO carries, checked: the gate's signature (constant time), its shape, and that it is not stale.

    A ticket (PROTOCOL.md, "Tickets") is `t1.` and base64url JSON, then `.` and base64url HMAC-SHA256 under the
    ticket key of everything before it."""
    if len(token) > TICKET_MOST:
        raise TicketError("too long")
    try:
        text = token.decode("ascii")
    except UnicodeError:
        raise TicketError("not a ticket")
    parts = text.split(".")
    if len(parts) != 3 or parts[0] != "t1":
        raise TicketError("not a ticket")
    good = hmac.new(key, ("%s.%s" % (parts[0], parts[1])).encode("ascii"), hashlib.sha256).digest()
    try:
        mac = base64.urlsafe_b64decode(parts[2] + "=" * (-len(parts[2]) % 4))
    except ValueError:
        mac = b""
    if not hmac.compare_digest(mac, good):
        raise TicketError("its signature is wrong")
    try:
        t = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except ValueError:
        raise TicketError("unreadable")
    if not (isinstance(t, dict) and isinstance(t.get("u"), str) and _ID.match(t["u"])
            and isinstance(t.get("l"), str) and _LOGIN.match(t["l"])
            and _whole(t.get("c")) and _whole(t.get("b")) and _whole(t.get("used"))
            and isinstance(t.get("day"), str) and _DAY.match(t["day"])
            and _whole(t.get("iat")) and _whole(t.get("exp")) and (t.get("x") is None or _whole(t.get("x")))):
        raise TicketError("not in the expected shape")
    if t["exp"] <= now:
        raise TicketError("it has expired")
    return t


class Account:
    """One account of the site's, as its tickets describe it, with what it has open and has used today."""

    def __init__(self, uid, login):
        self.uid = uid
        self.login = login
        self.conns = 8
        self.bytes_day = 1 << 30
        self.expires = None
        self.day = ""
        self.used = 0
        self.over = False          # today's bytes are used up (its sessions were ended)
        self.sessions = set()
        self.pend_in = self.pend_out = self.pend_conns = 0  # not yet reported to the gate

    def streams(self):
        return sum(len(s.streams) for s in self.sessions)


class Reporter:
    """Sends the gate what the relay did (PROTOCOL.md, "Tickets"): a JSON line each, over a Unix socket opened with
    the reports' secret. Kept in order and sent again after the gate comes back; a backlog beyond REPORT_QUEUE loses
    the oldest, and says so."""

    def __init__(self, path, secret):
        self.path = path
        self.secret = secret
        self.queue = collections.deque()
        self.event = asyncio.Event()
        self.lost = 0
        self.connected = False

    def put(self, record):
        if len(self.queue) >= REPORT_QUEUE:
            self.queue.popleft()
            self.lost += 1
        self.queue.append(record)
        self.event.set()

    async def run(self):
        delay = 1.0
        while True:
            writer = None
            try:
                reader, writer = await asyncio.open_unix_connection(self.path)
                writer.write((json.dumps({"auth": self.secret}) + "\n").encode())
                await writer.drain()
                if (await asyncio.wait_for(reader.readline(), 5)).strip() != b"ok":
                    raise OSError("the gate did not take the reports' secret")
                self.connected = True
                delay = 1.0
                log.info("reporting to the gate at %s", self.path)
                while True:
                    if self.lost:
                        log.warning("%d reports to the gate were lost while it could not be reached", self.lost)
                        self.lost = 0
                    while self.queue:
                        writer.write((json.dumps(self.queue[0], separators=(",", ":")) + "\n").encode())
                        await writer.drain()
                        self.queue.popleft()
                    self.event.clear()
                    await self.event.wait()
            except asyncio.CancelledError:
                raise
            except (OSError, asyncio.TimeoutError, EOFError) as exc:
                if self.connected or delay == 1.0:
                    log.warning("cannot report to the gate at %s (%s): trying again; %d reports wait",
                                self.path, message_for(exc), len(self.queue))
                self.connected = False
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30.0)
            finally:
                if writer is not None:
                    writer.close()


# ---------------------------------------------------------------- the server


def split_host(value):
    """'host:port' or '[v6]:port' to (host, port text or None)."""
    if value.startswith("["):
        end = value.find("]")
        if end < 0:
            return "", None
        rest = value[end + 1:]
        return value[1:end], (rest[1:] if rest.startswith(":") else None)
    host, _, port = value.partition(":")
    return host, (port or None)


def is_loopback_name(host):
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class NetServer:
    """The listening WebSocket server: HTTP upgrade, checks, then a Session per client."""

    def __init__(self, cfg, token, ticket_key=None, report_secret=None):
        self.cfg = cfg
        self.token = token.encode("utf-8") if token is not None else None
        # The site's relay (--tickets): tickets signed with this key, instead of the pairing token.
        self.ticket_key = ticket_key
        self.report_secret = report_secret
        self.accounts = {}   # account id -> Account
        self.revoked = {}    # account id -> when the gate dropped it (ms): tickets made before are refused
        self.reporter = Reporter(cfg.report_socket, report_secret) if ticket_key is not None and cfg.report_socket else None
        self.control_server = None
        self.background = []
        self.policy = Policy(cfg.no_private, cfg.allow_ports, cfg.deny_ports, cfg.own_networks)
        self.features = ["tcp", "udp", "dns", "websocket"]
        if icmp_supported(False) or icmp_supported(True):
            self.features.append("icmp")
        self.origins = {o.lower() for o in cfg.origins}
        self.server = None
        self.port = None
        self.active = 0
        self.counter = 0
        self.handlers = set()
        self.by_address = collections.Counter()  # client address -> WebSockets open or opening (--max-per-address)
        self.waiting = 0                           # WebSockets that have not yet shown a ticket or token

    async def start(self):
        ctx = None
        if self.cfg.tls_cert:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ctx.load_cert_chain(self.cfg.tls_cert, self.cfg.tls_key)
        self.tls = ctx is not None
        if self.cfg.unix_socket:
            # (For the site's web server on this machine alone: then the relay needs no IP address of this machine's,
            # and its unit may forbid it every local one, enforced by the kernel. Anyone may connect, as anyone may
            # reach /relay: it takes a ticket.)
            try:
                os.unlink(self.cfg.unix_socket)
            except FileNotFoundError:
                pass
            self.server = await asyncio.start_unix_server(self.handle, self.cfg.unix_socket, limit=16384)
            os.chmod(self.cfg.unix_socket, 0o666)
        else:
            self.server = await asyncio.start_server(
                self.handle, self.cfg.bind, self.cfg.port, ssl=ctx, limit=16384)
            self.port = self.server.sockets[0].getsockname()[1]
        if self.ticket_key is not None:
            self.policy.found = machine_addresses()
            self.background.append(asyncio.ensure_future(self._find_addresses()))
            if self.reporter is not None:
                self.background.append(asyncio.ensure_future(self.reporter.run()))
            self.background.append(asyncio.ensure_future(self._report_bytes()))
            if self.cfg.control_socket:
                try:
                    os.unlink(self.cfg.control_socket)
                except FileNotFoundError:
                    pass
                self.control_server = await asyncio.start_unix_server(self.control, self.cfg.control_socket, limit=4096)
                os.chmod(self.cfg.control_socket, 0o660)

    async def _find_addresses(self):
        """This machine's addresses, looked at again every minute (one may be added while the relay runs)."""
        while True:
            await asyncio.sleep(60)
            found = machine_addresses()
            if found - self.policy.found:
                log.info("own addresses now: %s", ", ".join(sorted(map(str, found))))
            self.policy.found = found

    async def stop(self):
        self.server.close()
        if self.control_server is not None:
            self.control_server.close()
        for task in list(self.handlers):
            task.cancel()
        await asyncio.gather(*self.handlers, return_exceptions=True)
        for account in self.accounts.values():
            self.flush(account)
        if self.reporter is not None and self.reporter.queue:
            await asyncio.sleep(0.2)  # (a moment for the last reports to go)
        for task in self.background:
            task.cancel()
        await asyncio.gather(*self.background, return_exceptions=True)

    # -- accounts (--tickets)

    def account_for(self, ticket):
        account = self.accounts.get(ticket["u"])
        if account is None:
            account = self.accounts[ticket["u"]] = Account(ticket["u"], ticket["l"])
        return account

    def roll(self, account):
        """A new UTC day: what was moved before it is reported under its own day, and the count starts again."""
        day = utc_day()
        if account.day != day:
            self.flush(account)
            account.day, account.used, account.over = day, 0, False

    def admit(self, account, ticket):
        """Whether a session with this ticket may start: None, or why not."""
        if ticket["iat"] <= self.revoked.get(account.uid, 0):
            return "this account may no longer use this relay"
        if ticket["x"] is not None and ticket["x"] <= now_ms():
            return "this account has expired"
        self.roll(account)
        if ticket["day"] == account.day:
            account.used = max(account.used, ticket["used"])
        account.login, account.conns, account.bytes_day, account.expires = ticket["l"], ticket["c"], ticket["b"], ticket["x"]
        if account.used >= account.bytes_day:
            return self.used_up(account)
        if len(account.sessions) >= self.cfg.sessions_per_account:
            return "this account has %d connections to this relay already" % len(account.sessions)
        return None

    @staticmethod
    def used_up(account):
        return ("this account's %s a day through this relay is used up: it starts again at midnight UTC"
                % human_size(account.bytes_day))

    def count(self, account, rx, tx):
        """Bytes an account moved; past its day's allowance every session of it is ended, saying why."""
        self.roll(account)
        account.used += rx + tx
        account.pend_in += rx
        account.pend_out += tx
        if account.used > account.bytes_day and not account.over:
            account.over = True
            log.info("%s: today's allowance is used up", account.login)
            asyncio.ensure_future(self.end_account(account, DENIED, self.used_up(account)))

    async def end_account(self, account, code, message):
        """Ends every session of an account; answers how many connections went with them."""
        if account is None:
            return 0
        dropped = account.streams()
        for session in list(account.sessions):
            await session.end(code, message)
        return dropped

    def flush(self, account):
        """Reports the bytes an account moved since the last report (and connections opened) to the gate."""
        if account is None or self.reporter is None or not (account.pend_in or account.pend_out or account.pend_conns):
            return
        self.reporter.put({"t": "bytes", "u": account.uid, "day": account.day or utc_day(),
                           "in": account.pend_in, "out": account.pend_out, "conns": account.pend_conns})
        account.pend_in = account.pend_out = account.pend_conns = 0

    def suspect(self, ip, why):
        """A refusal a client may be made to answer for: one line, `suspect <address> (<why>)`, for a log
        watcher. Only for an address known: behind the site's web server, the client's."""
        try:
            ipaddress.ip_address(ip or "")
        except ValueError:
            return
        log.warning("suspect %s (%s)", ip, why)

    def report_hello(self, ip, account, why):
        if self.reporter is not None:
            self.reporter.put({"t": "hello-refused", "u": account.uid if account else None,
                               "l": account.login if account else None, "ip": ip, "why": why[:200]})

    async def _report_bytes(self):
        """Every minute: each account's bytes, so that a long connection counts before it closes."""
        while True:
            await asyncio.sleep(REPORT_EVERY)
            today = utc_day()
            for uid, account in list(self.accounts.items()):
                self.roll(account)
                self.flush(account)
                if not account.sessions and account.day != today:
                    del self.accounts[uid]
            # (A ticket opens the relay for two minutes from when it was made: a drop older than that refuses nothing more.)
            for uid, at in list(self.revoked.items()):
                if at < now_ms() - 10 * 60_000:
                    del self.revoked[uid]

    async def control(self, reader, writer):
        """The gate's control socket: drop an account's connections, or say who has how many open."""
        try:
            line = await asyncio.wait_for(reader.readline(), 5)
            ask = json.loads(line) if line else None
            if not isinstance(ask, dict) or not isinstance(ask.get("auth"), str) or not hmac.compare_digest(
                    hashlib.sha256(ask["auth"].encode()).digest(), hashlib.sha256(self.report_secret.encode()).digest()):
                log.warning("control socket: a request without the right secret")
                answer = {"ok": False, "error": "auth"}
            elif ask.get("op") == "drop" and isinstance(ask.get("u"), str) and _ID.match(ask["u"]):
                uid = ask["u"]
                self.revoked[uid] = now_ms()
                why = ask.get("why") if isinstance(ask.get("why"), str) else "the account may no longer use this relay"
                dropped = await self.end_account(self.accounts.get(uid), DENIED, why[:200])
                if dropped or (self.accounts.get(uid) and self.accounts[uid].sessions):
                    log.info("control: dropped %s (%s)", uid, why[:200])
                answer = {"ok": True, "dropped": dropped}
            elif ask.get("op") == "status":
                answer = {"ok": True, "users": {a.uid: {"connections": a.streams(), "sessions": len(a.sessions), "today": a.used}
                                                for a in self.accounts.values() if a.sessions}}
            else:
                answer = {"ok": False, "error": "unknown request"}
            writer.write((json.dumps(answer) + "\n").encode())
            await writer.drain()
        except (OSError, ValueError, asyncio.TimeoutError):
            pass
        finally:
            writer.close()

    def shown(self, ws):
        """A WebSocket has shown its ticket (or token): no longer counted among those waiting."""
        if getattr(ws, "waiting", False):
            ws.waiting = False
            self.waiting -= 1

    def check_host(self, value):
        """DNS-rebinding defence: the Host must be this server, by a loopback name. (On a Unix socket only processes of
        this machine connect, and the web server in front says what it likes: nothing to defend.)"""
        if self.cfg.unix_socket:
            return True
        host, port = split_host(value or "")
        if port is None:
            port = "443" if self.tls else "80"
        if port != str(self.port):
            return False
        return self.cfg.listen_anywhere or is_loopback_name(host)

    async def refuse(self, writer, status, reason, why, peer):
        log.warning("refused %s: %s", peer, why)
        body = (reason + "\n").encode()
        head = "HTTP/1.1 %d %s\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n\r\n" % (
            status, reason, len(body))
        try:
            writer.write(head.encode() + body)
            await asyncio.wait_for(writer.drain(), 2)
        except (OSError, asyncio.TimeoutError):
            pass

    async def handle(self, reader, writer):
        self.handlers.add(asyncio.current_task())
        peer = "%s:%s" % (writer.get_extra_info("peername") or ("?", "?"))[:2]
        self.active += 1
        try:
            if self.active > self.cfg.max_connections:
                return await self.refuse(writer, 503, "Service Unavailable", "too many connections", peer)
            ws = await self.upgrade(reader, writer, peer)
            if ws is not None:
                self.counter += 1
                try:
                    await Session(self, ws, self.counter, peer).run()
                finally:
                    self.by_address[ws.address] -= 1
                    if self.by_address[ws.address] <= 0:
                        del self.by_address[ws.address]
                    if ws.waiting:
                        ws.waiting = False
                        self.waiting -= 1
        except asyncio.CancelledError:
            pass
        except (OSError, ssl.SSLError):
            pass
        except Exception:
            log.exception("internal error")
        finally:
            self.active -= 1
            self.handlers.discard(asyncio.current_task())
            writer.close()

    async def upgrade(self, reader, writer, peer):
        """Read the HTTP request, check it, answer 101. Returns a Ws, or None after refusing."""
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), HANDSHAKE_TIMEOUT)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError):
            return None
        except asyncio.LimitOverrunError:
            return await self.refuse(writer, 431, "Request Header Fields Too Large", "headers too big", peer)
        lines = raw.decode("latin-1").split("\r\n")[:-2]
        request = lines[0].split(" ")
        headers = {}
        client_ip = None
        if self.cfg.trust_forwarded:
            # (Behind the site's web server: the last address it added is the client's. Read first, for the
            # refusals below; a header seen twice is refused below, so the first one read is the only one.)
            for line in lines[1:]:
                name, colon, value = line.partition(":")
                if colon and name.lower() == "x-forwarded-for":
                    try:
                        client_ip = str(ipaddress.ip_address(value.split(",")[-1].strip()))
                    except ValueError:
                        pass
                    break

        async def bad(status, reason, why):
            self.suspect(client_ip, why)
            return await self.refuse(writer, status, reason, why, peer)
        for line in lines[1:]:
            name, colon, value = line.partition(":")
            if not colon or name != name.strip() or not name:
                return await bad(400, "Bad Request", "malformed header")
            name = name.lower()
            if name in headers:
                return await bad(400, "Bad Request", "repeated header " + name)
            headers[name] = value.strip()

        if not self.check_host(headers.get("host")):
            return await bad(403, "Forbidden", "Host header %r" % headers.get("host"))
        origin = headers.get("origin")
        if origin is None:
            if not self.cfg.allow_no_origin:
                return await bad(403, "Forbidden", "no Origin header")
        elif origin.lower() not in self.origins:
            return await bad(403, "Forbidden", "origin %r not allowed" % origin)
        if len(request) != 3 or request[0] != "GET" or request[2] != "HTTP/1.1":
            return await bad(400, "Bad Request", "not a GET")
        if request[1] != URL_PATH:
            return await bad(404, "Not Found", "path " + request[1][:50])
        key = headers.get("sec-websocket-key", "")
        try:
            good_key = len(base64.b64decode(key, validate=True)) == 16
        except ValueError:
            good_key = False
        if (headers.get("upgrade", "").lower() != "websocket"
                or "upgrade" not in [t.strip().lower() for t in headers.get("connection", "").split(",")]
                or headers.get("sec-websocket-version") != "13" or not good_key):
            return await bad(400, "Bad Request", "not a WebSocket upgrade")
        address = client_ip or peer.rsplit(":", 1)[0]
        # (Anyone may open one, and it may wait HELLO_DEADLINE for its first message: one address may hold only so
        # many, and those not yet shown a ticket only half the room, so they cannot shut out the accounts.)
        if self.cfg.max_per_address and self.by_address[address] >= self.cfg.max_per_address:
            return await bad(429, "Too Many Requests", "too many connections from %s" % address)
        if self.ticket_key is not None and self.waiting >= max(1, self.cfg.max_connections // 2):
            return await self.refuse(writer, 503, "Service Unavailable", "too many connections waiting for a ticket", peer)
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      "Sec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
        self.by_address[address] += 1
        self.waiting += 1
        ws = Ws(reader, writer)
        ws.address, ws.waiting = address, True
        if client_ip is not None:
            ws.client_ip = client_ip
        try:
            await writer.drain()
        except BaseException:
            self.by_address[address] -= 1
            self.waiting -= 1
            raise
        return ws


# ---------------------------------------------------------------- the pairing token


def config_dir():
    if sys.platform == "win32":
        base = os.environ.get("APPDATA") or os.path.expanduser("~")
    elif sys.platform == "darwin":
        base = os.path.expanduser("~/Library/Application Support")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return os.path.join(base, "ossys-netd")


def _write_private(path, text):
    """Write a file only its owner can read; replace any old one atomically."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), mode=0o700, exist_ok=True)
    tmp = path + ".new"
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text + "\n")
    os.replace(tmp, path)


def load_token(path, new):
    """Return (token, created). Makes the file on first use or with new=True."""
    if not new and os.path.exists(path):
        if os.name == "posix":
            st = os.stat(path)
            if st.st_mode & 0o077 or st.st_uid != os.getuid():
                raise SystemExit("%s is readable by other users or not yours: fix it or run with --new-token" % path)
        with open(path, encoding="utf-8") as f:
            token = f.read().strip()
        if len(token) < 16:
            raise SystemExit("%s does not hold a token (too short): run with --new-token" % path)
        return token, False
    token = secrets.token_urlsafe(32)
    _write_private(path, token)
    return token, True


# ---------------------------------------------------------------- the command line

HELP = """\
ossys-netd lets OSSys, running in your browser, open real TCP and UDP connections and
WebSockets, look up names and ping, from this computer. It listens on this machine only, for a
web page from an allowed origin that knows the pairing token.

WHAT A PAGE THAT HAS THE TOKEN CAN DO: make this computer connect out to any host and
port it can reach (your own network too, unless --no-private), with WebSockets carrying
headers of its choosing, and send datagrams and pings. It cannot listen for connections, read files or run commands. Port 25 is refused.
TO STOP: press Ctrl-C (or kill the process). Everything it opened is closed.
"""


def ports_arg(text):
    try:
        ports = [int(p) for p in text.split(",") if p.strip()]
    except ValueError:
        raise argparse.ArgumentTypeError("ports are numbers, separated by commas")
    if not ports or not all(0 < p < 65536 for p in ports):
        raise argparse.ArgumentTypeError("ports are 1 to 65535")
    return ports


def parse_args(argv=None):
    ap = argparse.ArgumentParser(prog="ossys-netd", description=HELP,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="port to listen on (default %(default)s)")
    ap.add_argument("--bind", default="127.0.0.1", metavar="ADDRESS",
                    help="address to listen on: 127.0.0.1 (default) or ::1. Anything else needs --listen-anywhere")
    ap.add_argument("--listen-anywhere", action="store_true",
                    help="allow --bind to be a non-loopback address, for a relay other machines use. "
                         "Requires --tls-cert and --tls-key: a remote relay must use TLS (wss://)")
    ap.add_argument("--tls-cert", metavar="PEM", help="TLS certificate chain, for wss://")
    ap.add_argument("--tls-key", metavar="PEM", help="TLS private key")
    ap.add_argument("--origin", action="append", default=[], metavar="URL",
                    help="allow another page origin, e.g. https://example.org (repeatable; no wildcards). "
                         "Always allowed: " + ", ".join(DEFAULT_ORIGINS))
    ap.add_argument("--allow-no-origin", action="store_true",
                    help="accept connections with no Origin header (tests, non-browser clients). RISKY: any "
                         "program on this machine that knows the token may then connect; browsers always send Origin")
    ap.add_argument("--token-file", metavar="PATH", help="where the token is kept (default: in the user's config directory)")
    ap.add_argument("--new-token", action="store_true", help="make a new token, replacing the old one")
    ap.add_argument("--no-print-token", action="store_true", help="do not print the token at start-up (for services)")
    ap.add_argument("--no-private", action="store_true",
                    help="refuse loopback, private, link-local and other non-public destinations. "
                         "Off by default: reaching your own network is a feature of the local helper")
    ap.add_argument("--allow-port", action="append", type=ports_arg, default=[], metavar="PORTS",
                    help="only these destination ports may be used (comma list, repeatable; replaces the default deny list)")
    ap.add_argument("--deny-port", action="append", type=ports_arg, default=[], metavar="PORTS",
                    help="refuse these destination ports as well as 25 (comma list, repeatable)")
    ap.add_argument("--max-connections", type=int, default=4, help="simultaneous WebSockets (default %(default)s)")
    ap.add_argument("--max-per-address", type=int, default=0, metavar="N",
                    help="simultaneous WebSockets from one client address, 0 for no limit (default %(default)s)")
    ap.add_argument("--max-streams", type=int, default=256, help="streams per WebSocket, at most 256 (default %(default)s)")
    site = ap.add_argument_group("the site's relay (on the server OSSys is served from, beside its sign-in gate)")
    site.add_argument("--tickets", action="store_true",
                      help="accept tickets the gate signed instead of the pairing token; private destinations are refused "
                           "(as --no-private), only the --origin given are allowed, and each account is held to its limits")
    site.add_argument("--ticket-key-file", metavar="PATH",
                      help="the key tickets are signed with (default: the systemd credential ticket-key)")
    site.add_argument("--report-secret-file", metavar="PATH",
                      help="the secret the gate's sockets are opened with (default: the systemd credential relay-report)")
    site.add_argument("--report-socket", metavar="PATH", help="the gate's Unix socket for reports")
    site.add_argument("--control-socket", metavar="PATH", help="a Unix socket the gate drops accounts through")
    site.add_argument("--own-address", action="append", default=[], metavar="ADDRESS",
                      help="an address (or network, a/n) of this server's, never connected to (repeatable)")
    site.add_argument("--unix-socket", metavar="PATH",
                      help="listen on this Unix socket (for the site's web server) instead of an address and port")
    site.add_argument("--trust-forwarded", action="store_true",
                      help="take the client's address from the last X-Forwarded-For entry (behind the site's web server)")
    site.add_argument("--sessions-per-account", type=int, default=SESSIONS_PER_ACCOUNT,
                      help="WebSockets one account may have at once (default %(default)s)")
    ap.add_argument("-v", "--verbose", action="store_true", help="log more")
    ap.add_argument("--version", action="version", version=NAME)
    cfg = ap.parse_args(argv)

    cfg.allow_ports = {p for lst in cfg.allow_port for p in lst} or None
    cfg.deny_ports = {25} | {p for lst in cfg.deny_port for p in lst}
    cfg.own_networks = []
    for own in cfg.own_address:
        try:
            cfg.own_networks.append(ipaddress.ip_network(own, strict=False))
        except ValueError:
            ap.error("--own-address must be an address or a network: %r" % own)
    if cfg.tickets:
        cfg.no_private = True
        if not cfg.origin:
            ap.error("--tickets needs the site's own --origin (https://its.domain)")
        if not 1 <= cfg.sessions_per_account <= 64:
            ap.error("--sessions-per-account is 1 to 64")
        if cfg.unix_socket and not cfg.trust_forwarded:
            ap.error("--unix-socket needs --trust-forwarded: the client's address comes from the web server")
    elif cfg.report_socket or cfg.control_socket or cfg.ticket_key_file or cfg.unix_socket:
        ap.error("--report-socket, --control-socket, --ticket-key-file and --unix-socket go with --tickets")
    cfg.origins = [] if cfg.tickets else list(DEFAULT_ORIGINS)
    for origin in cfg.origin:
        o = origin.rstrip("/")
        scheme, sep, rest = o.partition("://")
        if scheme not in ("http", "https") or not sep or not rest or "*" in o or any(c in rest for c in "/?#@ "):
            ap.error("--origin must look like https://host[:port], with no wildcard: %r" % origin)
        cfg.origins.append(o)
    if not 0 <= cfg.port < 65536 or not 1 <= cfg.max_streams <= 256 or cfg.max_connections < 1 or cfg.max_per_address < 0:
        ap.error("--port, --max-streams or --max-connections out of range")
    if bool(cfg.tls_cert) != bool(cfg.tls_key):
        ap.error("--tls-cert and --tls-key go together")
    try:
        loopback = ipaddress.ip_address(cfg.bind).is_loopback
    except ValueError:
        ap.error("--bind must be an IP address, not a name")
    if not loopback and not (cfg.listen_anywhere and cfg.tls_cert):
        ap.error("refusing to listen on %s: only loopback is allowed unless --listen-anywhere is given "
                 "with --tls-cert and --tls-key" % cfg.bind)
    if cfg.listen_anywhere and not cfg.tls_cert:
        ap.error("--listen-anywhere needs --tls-cert and --tls-key")
    return cfg


def read_secret(path, what):
    """A key or secret from a file only its owner may read (a systemd credential is one)."""
    try:
        if os.name == "posix" and os.stat(path).st_mode & 0o077:
            raise SystemExit("%s (%s) may be read by others than its owner: make it mode 0600" % (path, what))
        with open(path, encoding="utf-8") as f:
            text = f.read().strip()
    except OSError as exc:
        raise SystemExit("cannot read %s (%s): %s" % (what, path, exc.strerror or exc))
    if len(text) < 32:
        raise SystemExit("%s (%s) is too short: 32 characters at least (`openssl rand -hex 32`)" % (what, path))
    return text


def key_bytes(text):
    """A key as the gate reads it: hexadecimal if it reads as such, else its text."""
    if len(text) % 2 == 0 and re.fullmatch(r"[0-9a-fA-F]+", text):
        return bytes.fromhex(text)
    return text.encode("utf-8")


def credential(name):
    folder = os.environ.get("CREDENTIALS_DIRECTORY")
    return os.path.join(folder, name) if folder else None


async def serve(cfg, token, ticket_key=None, report_secret=None):
    server = NetServer(cfg, token, ticket_key, report_secret)
    await server.start()
    scheme = "wss" if server.tls else "ws"
    if cfg.unix_socket:
        print("%s listening on the Unix socket %s (%s)" % (NAME, cfg.unix_socket, URL_PATH), flush=True)
    else:
        print("%s listening on %s://%s%s" % (NAME, scheme, endpoint(cfg.bind, server.port), URL_PATH), flush=True)
    print("allowed origins: " + ", ".join(cfg.origins), flush=True)
    if ticket_key is not None:
        print("the site's relay: tickets from the gate; reports to %s; control at %s" % (
            cfg.report_socket or "(nowhere)", cfg.control_socket or "(none)"), flush=True)
    print("features: " + ", ".join(server.features)
          + ("" if "icmp" in server.features else "  (ping unavailable: this computer does not allow unprivileged ICMP)"),
          flush=True)
    print("Press Ctrl-C to stop.", flush=True)
    try:
        await asyncio.Event().wait()
    finally:
        await server.stop()


def main(argv=None):
    cfg = parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if cfg.verbose else logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    logging.getLogger("asyncio").setLevel(logging.WARNING)
    if cfg.tickets:
        key_file = cfg.ticket_key_file or credential("ticket-key")
        secret_file = cfg.report_secret_file or credential("relay-report")
        if not key_file:
            raise SystemExit("--tickets needs --ticket-key-file (or the systemd credential ticket-key)")
        ticket_key = key_bytes(read_secret(key_file, "the ticket key"))
        if len(ticket_key) < 32:
            raise SystemExit("the ticket key is shorter than 32 bytes")
        report_secret = None
        if cfg.report_socket or cfg.control_socket:
            if not secret_file:
                raise SystemExit("the gate's sockets need --report-secret-file (or the systemd credential relay-report)")
            report_secret = read_secret(secret_file, "the reports' secret")
        else:
            log.warning("no --report-socket: connections are not reported to the gate, so not in its log")
        try:
            asyncio.run(serve(cfg, None, ticket_key, report_secret))
        except KeyboardInterrupt:
            print("stopped", flush=True)
        return 0
    env = os.environ.get("OSSYS_NETD_TOKEN")
    if env:
        if len(env) < 16:
            raise SystemExit("OSSYS_NETD_TOKEN is too short (16 characters at least)")
        token, shown = env, False
    else:
        path = cfg.token_file or os.path.join(config_dir(), "token")
        token, created = load_token(path, cfg.new_token)
        shown = not cfg.no_print_token
        if created:
            print("made a new token in " + path, flush=True)
    if shown:
        print("Pairing token (enter it in OSSys: Configure > Network):  " + token, flush=True)
    try:
        asyncio.run(serve(cfg, token))
    except KeyboardInterrupt:
        print("stopped", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
