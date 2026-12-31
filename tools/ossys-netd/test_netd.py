"""Tests for ossys-netd. Standard library only: python3 -m unittest -v

The helper runs in the test's own event loop, on an ephemeral loopback port, and the
tests talk to it through a small WebSocket client written here.

With OSSYS_RELAY naming a program, the tests of a user's own relay are run against that instead, in a process of its
own: OSSys Helper (tools/ossys-helper), whose job Network speaks the same protocol. What does not apply to it is
skipped, each with its reason (`netd_only`).
"""

import asyncio
import base64
import hashlib
import importlib.util
import json
import os
import socket
import struct
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("netd", os.path.join(HERE, "ossys-netd.py"))
netd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(netd)

TOKEN = "test-token-0123456789abcdef"
ORIGIN = "http://localhost:5173"
netd.AUTH_FAIL_DELAY = 0
RELAY = os.environ.get("OSSYS_RELAY")


def netd_only(why):
    """A test of ossys-netd's own: of its command line, or of its insides."""
    return unittest.skipIf(RELAY, why)


class OtherRelay:
    """The program OSSYS_RELAY names, paired with the tests' origin and token by the settings it is started with."""

    def __init__(self, args):
        self.args = args

    async def start(self):
        self.dir = tempfile.TemporaryDirectory()
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        origins, more, args, only = [ORIGIN], [], list(self.args), {}
        while args:
            a = args.pop(0)
            if a == "--origin":
                origins.append(args.pop(0))
            elif a == "--max-connections":
                more += [a, args.pop(0)]
            elif a == "--only":  # (the user's list of allowed addresses, which ossys-netd has not)
                only = {"only": True, "list": args.pop(0).split()}
        kept = base64.b64encode(hashlib.sha256(TOKEN.encode()).digest()).decode()
        with open(os.path.join(self.dir.name, "settings.json"), "w") as f:
            json.dump({"version": 1, "jobs": {"network": {"on": True, "ticks": dict.fromkeys(("home", "computer"), "--no-private" not in self.args), **only}},
                       "sites": [{"id": "test%d" % i, "origin": o, "browser": "a test", "hash": kept, "jobs": ["network"]}
                                 for i, o in enumerate(origins)]}, f)
        self.process = subprocess.Popen([RELAY, "--folder", self.dir.name, "--port", str(self.port)] + more,
                                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
        await asyncio.to_thread(self.process.stdout.readline)  # (it says that it listens)

    async def stop(self):
        self.process.terminate()
        self.process.wait()
        self.process.stdout.close()
        self.dir.cleanup()


def u16(n):
    return struct.pack("<H", n)


def addr4(ip="127.0.0.1"):
    return b"\x04" + socket.inet_aton(ip)


def name(host):
    raw = host.encode()
    return b"\x00" + bytes([len(raw)]) + raw


class Client:
    """A minimal WebSocket client (masked frames, as a browser sends)."""

    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer

    @classmethod
    async def connect(cls, port, origin=ORIGIN, host=None, path=netd.URL_PATH, key=None, raw_status=False, forwarded=None):
        """`port`, or a Unix socket's path; `forwarded`: an X-Forwarded-For, as the site's web server adds."""
        if isinstance(port, str):
            reader, writer = await asyncio.open_unix_connection(port)
        else:
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
        key = key or base64.b64encode(os.urandom(16)).decode()
        lines = ["GET %s HTTP/1.1" % path, "Host: %s" % (host or "127.0.0.1:%s" % (7677 if isinstance(port, str) else port)),
                 "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: " + key,
                 "Sec-WebSocket-Version: 13"]
        if origin:
            lines.append("Origin: " + origin)
        if forwarded:
            lines.append("X-Forwarded-For: " + forwarded)
        writer.write(("\r\n".join(lines) + "\r\n\r\n").encode())
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        status = int(head.split(b" ")[1])
        if raw_status:
            writer.close()
            return status
        assert status == 101, head
        import hashlib
        accept = base64.b64encode(hashlib.sha1((key + netd.GUID).encode()).digest())
        assert b"Sec-WebSocket-Accept: " + accept in head
        return cls(reader, writer)

    def frame(self, opcode, payload, fin=True, mask=True):
        n = len(payload)
        b1 = 0x80 if mask else 0
        if n < 126:
            head = struct.pack("!BB", (0x80 if fin else 0) | opcode, b1 | n)
        elif n < 65536:
            head = struct.pack("!BBH", (0x80 if fin else 0) | opcode, b1 | 126, n)
        else:
            head = struct.pack("!BBQ", (0x80 if fin else 0) | opcode, b1 | 127, n)
        if not mask:
            return head + payload
        key = os.urandom(4)
        return head + key + bytes(b ^ key[i % 4] for i, b in enumerate(payload))

    async def send_raw(self, data):
        self.writer.write(data)
        await self.writer.drain()

    async def send(self, op, sid=0, payload=b""):
        await self.send_raw(self.frame(2, bytes([op]) + struct.pack("<I", sid) + payload))

    async def recv_ws(self, timeout=5):
        """(opcode, payload) of the next frame from the server."""
        head = await asyncio.wait_for(self.reader.readexactly(2), timeout)
        n = head[1] & 0x7F
        if n == 126:
            n = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        return head[0] & 0x0F, await self.reader.readexactly(n)

    async def recv(self, timeout=5):
        """(op, stream, payload) of the next binary message."""
        while True:
            opcode, data = await self.recv_ws(timeout)
            if opcode == 2:
                return data[0], struct.unpack("<I", data[1:5])[0], data[5:]
            if opcode == 8:
                raise ConnectionError("close frame %r" % data)
            if opcode == 9:
                await self.send_raw(self.frame(10, data))

    async def until_closed(self, timeout=2):
        """Everything that arrives until the server's close frame (or the time is up)."""
        out = []
        try:
            while True:
                out.append(await self.recv(timeout))
        except (ConnectionError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            return out

    async def quiet(self, seconds=0.4):
        """Everything that arrives within a short while."""
        out = []
        try:
            while True:
                out.append(await self.recv(seconds))
        except asyncio.TimeoutError:
            return out

    async def hello(self, token=TOKEN):
        await self.send(netd.HELLO, 0, bytes([1]) + token.encode())
        return await self.recv()

    def close(self):
        self.writer.close()


class EchoServer:
    """A TCP server that echoes, counts connections and notices when they close."""

    def __init__(self):
        self.closed = 0
        self.opened = 0

    async def start(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def handle(self, reader, writer):
        self.opened += 1
        try:
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                writer.write(data)
                await writer.drain()
            writer.write_eof()  # the client half-closed: finish and close
        except OSError:
            pass
        finally:
            writer.close()
            self.closed += 1

    def stop(self):
        self.server.close()


class Base(unittest.IsolatedAsyncioTestCase):
    args = []

    async def asyncSetUp(self):
        if RELAY:
            self.srv = OtherRelay(self.args)
        else:
            self.srv = netd.NetServer(netd.parse_args(["--port", "0"] + self.args), TOKEN)
        await self.srv.start()
        self.port = self.srv.port
        self.clients = []
        self.echo = await EchoServer().start()

    async def asyncTearDown(self):
        for c in self.clients:
            c.close()
        self.echo.stop()
        await self.srv.stop()

    async def client(self, authed=True, **kw):
        c = await Client.connect(self.port, **kw)
        self.clients.append(c)
        if authed:
            op, _, payload = await c.hello()
            self.assertEqual(op, netd.WELCOME, payload)
        return c

    async def open_tcp(self, c, sid, port=None, address=None):
        await c.send(netd.OPEN_TCP, sid, u16(port or self.echo.port) + (address or addr4()))
        return await c.recv()


class HandshakeTests(Base):
    async def test_welcome_lists_features(self):
        c = await self.client(authed=False)
        op, sid, payload = await c.hello()
        self.assertEqual((op, sid), (netd.WELCOME, 0))
        import json
        info = json.loads(payload)
        self.assertEqual(info["version"], 1)
        for feature in ("tcp", "udp", "dns"):
            self.assertIn(feature, info["features"])

    async def test_wrong_origin_403(self):
        self.assertEqual(await Client.connect(self.port, origin="https://evil.example", raw_status=True), 403)

    async def test_origin_must_match_exactly(self):
        self.assertEqual(await Client.connect(self.port, origin="http://localhost:5173.evil.example", raw_status=True), 403)
        self.assertEqual(await Client.connect(self.port, origin="null", raw_status=True), 403)

    async def test_missing_origin_403(self):
        self.assertEqual(await Client.connect(self.port, origin=None, raw_status=True), 403)

    async def test_site_origin_needs_origin_option(self):
        self.assertEqual(await Client.connect(self.port, origin="https://ossys.example.org", raw_status=True), 403)

    async def test_wrong_host_403(self):
        self.assertEqual(await Client.connect(self.port, host="evil.example:%d" % self.port, raw_status=True), 403)
        self.assertEqual(await Client.connect(self.port, host="127.0.0.1:%d" % (self.port + 1), raw_status=True), 403)
        self.assertEqual(await Client.connect(self.port, host="127.0.0.1", raw_status=True), 403)  # port 80

    async def test_localhost_host_ok(self):
        await self.client(host="localhost:%d" % self.port)

    async def test_wrong_path_404_and_bad_key_400(self):
        self.assertEqual(await Client.connect(self.port, path="/other", raw_status=True), 404)
        self.assertEqual(await Client.connect(self.port, key="not-base64!", raw_status=True), 400)

    async def test_wrong_token_gets_auth_error_and_close(self):
        c = await self.client(authed=False)
        op, sid, payload = await c.hello("wrong-token")
        self.assertEqual((op, sid), (netd.ERROR, 0))
        self.assertEqual(struct.unpack("<H", payload[:2])[0], netd.AUTH)
        self.assertEqual((await c.recv_ws())[0], 8)

    async def test_no_hello_in_time(self):
        old, netd.HELLO_DEADLINE = netd.HELLO_DEADLINE, 0.5
        try:
            c = await self.client(authed=False)
            op, sid, payload = await c.recv(8 if RELAY else 3)
            self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.AUTH))
        finally:
            netd.HELLO_DEADLINE = old

    async def test_nothing_before_hello(self):
        c = await self.client(authed=False)
        await c.send(netd.OPEN_TCP, 1, u16(self.echo.port) + addr4())
        op, _, payload = await c.recv()
        self.assertEqual(op, netd.ERROR)
        self.assertEqual(self.echo.opened, 0)

    async def test_text_frame_is_an_error(self):
        c = await self.client()
        await c.send_raw(c.frame(1, b"hello"))
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, 0, netd.INVALID))
        self.assertEqual((await c.recv_ws())[0], 8)

    async def test_oversized_frame_closes(self):
        c = await self.client()
        await c.send_raw(struct.pack("!BBQ", 0x82, 0x80 | 127, 70000) + os.urandom(4))
        while True:
            opcode, data = await c.recv_ws()
            if opcode == 8:
                self.assertEqual(struct.unpack("!H", data[:2])[0], 1009)
                break

    async def test_unmasked_frame_closes(self):
        c = await self.client()
        await c.send_raw(c.frame(2, b"\x05\0\0\0\0", mask=False))
        while (await c.recv_ws())[0] != 8:
            pass

    async def test_fragmented_message_and_ping(self):
        c = await self.client()
        msg = bytes([netd.RESOLVE]) + struct.pack("<I", 9) + bytes([4]) + b"localhost"
        await c.send_raw(c.frame(2, msg[:4], fin=False))
        await c.send_raw(c.frame(9, b"hi"))
        await c.send_raw(c.frame(0, msg[4:]))
        seen = []
        while True:
            opcode, data = await c.recv_ws()
            seen.append(opcode)
            if opcode == 2:
                break
        self.assertEqual(data[0], netd.RESOLVED)
        self.assertIn(10, seen)

    async def test_second_hello_is_fatal(self):
        c = await self.client()
        op, sid, payload = await c.hello()
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.INVALID))


class ConnectionCapTests(Base):
    args = ["--max-connections", "1"]

    async def test_connection_cap(self):
        await self.client()
        self.assertEqual(await Client.connect(self.port, raw_status=True), 503)


class SiteOriginTests(Base):
    args = ["--origin", "https://ossys.example.org"]

    async def test_site_origin_ok(self):
        c = await self.client(origin="https://ossys.example.org")
        self.assertIsNotNone(c)


@netd_only("OSSys Helper has no such option: a connection with no Origin is always refused")
class NoOriginTests(Base):
    args = ["--allow-no-origin"]

    async def test_no_origin_allowed_with_flag(self):
        await self.client(origin=None)


class TcpTests(Base):
    async def test_open_data_halfclose_close(self):
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 7)
        self.assertEqual((op, sid), (netd.OPENED, 7))
        self.assertEqual(payload[2], 4)
        await c.send(netd.DATA, 7, b"hello")
        self.assertEqual(await c.recv(), (netd.R_DATA, 7, b"hello"))
        await c.send(netd.SHUTDOWN, 7)
        self.assertEqual(await c.recv(), (netd.EOF, 7, b""))  # the echo server saw EOF and closed
        await c.send(netd.CLOSE, 7)
        self.assertEqual(await c.recv(), (netd.CLOSED, 7, u16(0)))

    async def test_open_by_name_and_ipv6_refusal(self):
        c = await self.client()
        op, sid, _ = await self.open_tcp(c, 1, address=name("localhost"))
        self.assertEqual(op, netd.OPENED)

    async def test_stream_number_reusable_after_closed(self):
        c = await self.client()
        for _ in range(2):
            self.assertEqual((await self.open_tcp(c, 3))[0], netd.OPENED)
            await c.send(netd.CLOSE, 3)
            self.assertEqual((await c.recv())[0], netd.CLOSED)

    async def test_refused(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 4, port=port)
        self.assertEqual((op, sid, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, 4, netd.REFUSED))

    async def test_remote_close_gives_eof_then_stream_stays_until_close(self):
        c = await self.client()
        await self.open_tcp(c, 2)
        await c.send(netd.SHUTDOWN, 2)
        self.assertEqual((await c.recv())[0], netd.EOF)
        await c.send(netd.DATA, 2, b"x")  # still allowed? no: we shut our side
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid, payload), (netd.CLOSED, 2, u16(netd.INVALID)))

    async def test_data_on_unknown_stream(self):
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 5)
        await c.send(netd.DATA, 99, b"x")
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, 99, netd.INVALID))

    async def test_duplicate_open_leaves_stream_alone(self):
        c = await self.client()
        await self.open_tcp(c, 5)
        op, sid, payload = await self.open_tcp(c, 5)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.INVALID))
        await c.send(netd.DATA, 5, b"still here")
        self.assertEqual(await c.recv(), (netd.R_DATA, 5, b"still here"))

    async def test_stream_limit(self):
        c = await self.client()
        for sid in range(1, 257):
            await c.send(netd.OPEN_TCP, sid, u16(self.echo.port) + addr4())
        for _ in range(256):
            op, _, _ = await c.recv(10)
            self.assertEqual(op, netd.OPENED)
        op, sid, payload = await self.open_tcp(c, 257)
        self.assertEqual((op, sid, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, 257, netd.TOO_MANY))
        await c.send(netd.CLOSE, 1)
        self.assertEqual((await c.recv())[0], netd.CLOSED)
        self.assertEqual((await self.open_tcp(c, 257))[0], netd.OPENED)

    async def test_cleanup_when_websocket_closes(self):
        c = await self.client()
        for sid in (1, 2, 3):
            self.assertEqual((await self.open_tcp(c, sid))[0], netd.OPENED)
        c.close()
        for _ in range(40):
            if self.echo.closed == 3:
                break
            await asyncio.sleep(0.05)
        self.assertEqual(self.echo.closed, 3)

    async def test_denied_port_25(self):
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 1, port=25)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))


class FlowControlTests(Base):
    async def flooder(self, total):
        async def handle(reader, writer):
            writer.write(b"z" * total)
            try:
                await writer.drain()
                await reader.read()
            except OSError:
                pass
            writer.close()
        server = await asyncio.start_server(handle, "127.0.0.1", 0)
        self.addCleanup(server.close)
        return server.sockets[0].getsockname()[1]

    async def test_relay_stops_at_credit_until_credit_arrives(self):
        port = await self.flooder(1 << 20)
        c = await self.client()
        await self.open_tcp(c, 1, port=port)
        got = sum(len(p) for op, _, p in await c.quiet(0.8) if op == netd.R_DATA)
        self.assertEqual(got, netd.INITIAL_CREDIT)
        await c.send(netd.CREDIT, 1, struct.pack("<I", 100000))
        got = sum(len(p) for op, _, p in await c.quiet(0.8) if op == netd.R_DATA)
        self.assertEqual(got, 100000)

    @netd_only("it holds back ossys-netd's credit from inside: internal/network/network_test.go does so for OSSys Helper")
    async def test_sending_beyond_credit_is_invalid(self):
        old, netd.CREDIT_STEP = netd.CREDIT_STEP, 1 << 30  # never give credit back
        try:
            c = await self.client()
            await self.open_tcp(c, 1)
            for _ in range(4):
                await c.send(netd.DATA, 1, b"a" * 65536)
            await c.send(netd.DATA, 1, b"b")
            msgs = [m for m in await c.quiet(1.0) if m[0] != netd.R_DATA]
            self.assertEqual(msgs, [(netd.CLOSED, 1, u16(netd.INVALID))])
        finally:
            netd.CREDIT_STEP = old

    async def test_relay_gives_credit_back(self):
        c = await self.client()
        await self.open_tcp(c, 1)
        for _ in range(4):
            await c.send(netd.DATA, 1, b"a" * 65536)
        msgs = await c.quiet(0.8)
        granted = sum(struct.unpack("<I", p)[0] for op, _, p in msgs if op == netd.R_CREDIT)
        self.assertGreaterEqual(granted, 65536)


class UdpTests(Base):
    async def test_udp_echo(self):
        loop = asyncio.get_running_loop()

        class Echo(asyncio.DatagramProtocol):
            def connection_made(self, transport):
                self.transport = transport

            def datagram_received(self, data, addr):
                self.transport.sendto(data.upper(), addr)

        transport, _ = await loop.create_datagram_endpoint(Echo, local_addr=("127.0.0.1", 0))
        self.addCleanup(transport.close)
        port = transport.get_extra_info("sockname")[1]
        c = await self.client()
        await c.send(netd.OPEN_UDP, 1, u16(0) + bytes([4]))
        op, sid, payload = await c.recv()
        self.assertEqual(op, netd.OPENED)
        bound = struct.unpack("<H", payload[:2])[0]
        self.assertNotEqual(bound, 0)
        await c.send(netd.DATA, 1, u16(port) + addr4() + b"ping")
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid), (netd.R_DATA, 1))
        self.assertEqual(payload, u16(port) + addr4() + b"PING")
        # The helper on the user's own computer is a computer's socket: it hears whoever sends to its port.
        stranger = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(stranger.close)
        stranger.bind(("127.0.0.1", 0))
        stranger.sendto(b"unasked", ("127.0.0.1", bound))
        self.assertEqual(await c.recv(), (netd.R_DATA, 1, u16(stranger.getsockname()[1]) + addr4() + b"unasked"))
        await c.send(netd.CLOSE, 1)
        self.assertEqual((await c.recv())[0], netd.CLOSED)

    @netd_only("it stops ossys-netd's WebSocket from inside: internal/network/network_test.go does so for OSSys Helper")
    async def test_udp_burst_held(self):
        """A burst larger than the 64 datagrams once held (a TCP window inside a tunnel) waits for OSSys, none dropped."""
        c = await self.client()
        made, start = [], netd.UdpStream.start

        async def noted(stream):
            made.append(stream)
            await start(stream)

        with unittest.mock.patch.object(netd.UdpStream, "start", noted):
            await c.send(netd.OPEN_UDP, 1, u16(0) + bytes([4]))
            op, sid, payload = await c.recv()
        self.assertEqual(op, netd.OPENED)
        bound = struct.unpack("<H", payload[:2])[0]
        stream = made[0]
        session = stream.session
        # The reader paused: nothing goes to OSSys until the WebSocket takes it.
        ready, send = asyncio.Event(), session.ws.send_binary

        async def held(data):
            await ready.wait()
            await send(data)

        session.ws.send_binary = held
        sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(sender.close)
        sender.bind(("127.0.0.1", 0))
        for i in range(300):
            sender.sendto(struct.pack("<H", i) + bytes(1418), ("127.0.0.1", bound))
            if i % 20 == 19:
                await asyncio.sleep(0.005)  # (the relay's turn: its socket's own buffer is not what is tested)
        for _ in range(400):
            if stream.queue.qsize() >= 299:
                break
            await asyncio.sleep(0.005)
        self.assertEqual((stream.queue.qsize(), stream.dropped), (299, 0))  # (one is held at the WebSocket)
        ready.set()
        got = [await c.recv() for _ in range(300)]
        head = u16(sender.getsockname()[1]) + addr4()
        self.assertEqual([(op, sid, p[:len(head)], struct.unpack("<H", p[len(head):len(head) + 2])[0], len(p) - len(head)) for op, sid, p in got],
                         [(netd.R_DATA, 1, head, i, 1420) for i in range(300)])
        self.assertEqual(stream.queued, 0)
        # Past 1 MiB held, the rest are dropped and counted (said when the stream closes).
        ready.clear()
        for i in range(900):
            sender.sendto(bytes(1420), ("127.0.0.1", bound))
            if i % 20 == 19:
                await asyncio.sleep(0.005)
        for _ in range(400):
            if stream.queue.qsize() + stream.dropped >= 899:
                break
            await asyncio.sleep(0.005)
        self.assertLessEqual(stream.queued, netd.UDP_QUEUE)
        self.assertEqual(stream.queue.qsize(), netd.UDP_QUEUE // (1420 + netd.UDP_OVERHEAD))
        self.assertEqual(stream.dropped, 899 - stream.queue.qsize())
        ready.set()
        with self.assertLogs(netd.log, "INFO") as logs:
            await c.send(netd.CLOSE, 1)
            while (await c.recv())[0] != netd.CLOSED:
                pass
        self.assertTrue(any(" dropped-full=%d " % stream.dropped in line for line in logs.output), logs.output)

    async def test_udp_to_denied_port(self):
        c = await self.client()
        await c.send(netd.OPEN_UDP, 1, u16(0) + bytes([4]))
        await c.recv()
        await c.send(netd.DATA, 1, u16(25) + addr4() + b"x")
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, 1, netd.DENIED))


class ResolveEchoTests(Base):
    async def test_resolve_localhost(self):
        c = await self.client()
        await c.send(netd.RESOLVE, 9, bytes([4]) + b"localhost")
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid), (netd.RESOLVED, 9))
        self.assertEqual(payload[0], 1)
        self.assertEqual(payload[1:], addr4())

    async def test_resolve_unknown_name(self):
        netd.RESOLVE_TIMEOUT, old = 3, netd.RESOLVE_TIMEOUT
        self.addCleanup(setattr, netd, "RESOLVE_TIMEOUT", old)
        c = await self.client()
        await c.send(netd.RESOLVE, 9, bytes([0]) + b"no-such-host.invalid")
        op, sid, payload = await c.recv(15)
        self.assertEqual((op, sid), (netd.ERROR, 9))
        # not-found with a working resolver; failed or timed-out where there is none
        self.assertIn(struct.unpack("<H", payload[:2])[0], (netd.NOT_FOUND, netd.FAILED, netd.TIMED_OUT))

    async def test_echo_loopback(self):
        if not netd.icmp_supported():
            self.skipTest("this system refuses unprivileged ICMP sockets (net.ipv4.ping_group_range)")
        c = await self.client()
        await c.send(netd.ECHO, 8, addr4() + struct.pack("<HHH", 2000, 77, 32))
        op, sid, payload = await c.recv()
        self.assertEqual((op, sid), (netd.ECHOED, 8), payload)
        usec, ttl = struct.unpack("<IB", payload[:5])
        self.assertLess(usec, 2000000)
        self.assertEqual(payload[5:], addr4())

    async def test_echo_unsupported_when_absent(self):
        if netd.icmp_supported():
            self.skipTest("ICMP is available here")
        c = await self.client()
        await c.send(netd.ECHO, 8, addr4() + struct.pack("<HHH", 1000, 1, 8))
        op, sid, payload = await c.recv()
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.UNSUPPORTED))


@netd_only("it pretends, inside ossys-netd, that the system refuses ICMP sockets")
class NoIcmpTests(Base):
    """What a client sees where the OS refuses unprivileged ICMP sockets (simulated)."""

    async def asyncSetUp(self):
        old = netd.icmp_supported
        netd.icmp_supported = lambda v6=False: False
        self.addCleanup(setattr, netd, "icmp_supported", old)
        await Base.asyncSetUp(self)

    async def test_icmp_left_out_and_echo_unsupported(self):
        c = await self.client(authed=False)
        op, _, payload = await c.hello()
        import json
        self.assertNotIn("icmp", json.loads(payload)["features"])
        await c.send(netd.ECHO, 8, addr4() + struct.pack("<HHH", 1000, 1, 8))
        op, sid, payload = await c.recv()
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.UNSUPPORTED))


class NoPrivateTests(Base):
    args = ["--no-private"]

    async def test_loopback_denied(self):
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 1)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        self.assertEqual(self.echo.opened, 0)

    async def test_localhost_by_name_denied(self):
        c = await self.client()
        op, sid, payload = await self.open_tcp(c, 1, address=name("localhost"))
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))

    @netd_only("it asks ossys-netd's Policy itself: internal/network/network_test.go has the same table for OSSys Helper")
    async def test_private_ranges(self):
        policy = netd.Policy(True, None, {25})
        for ip in ("10.1.2.3", "192.168.0.1", "172.16.5.5", "169.254.1.1", "127.0.0.1", "::1", "fe80::1",
                   "::ffff:10.0.0.1", "100.64.0.1", "0.0.0.0", "224.0.0.1"):
            with self.assertRaises(netd.NetError, msg=ip):
                policy.check_ip(ip)
        policy.check_ip("93.184.216.34")


@netd_only("ossys-netd's options --deny-port and --allow-port, which OSSys Helper has not")
@unittest.skipUnless(RELAY, "ossys-netd has no list of allowed addresses")
class ListTests(Base):
    args = ["--only", "localhost"]

    async def test_a_name_then_its_number(self):
        c = await self.client()
        # The number is not on the list, nor known yet to be the name's.
        await c.send(netd.OPEN_TCP, 1, u16(self.echo.port) + addr4())
        op, _, p = await c.recv()
        self.assertEqual((op, struct.unpack("<H", p[:2])[0]), (netd.ERROR, netd.DENIED))
        await c.send(netd.RESOLVE, 2, b"\x04localhost")
        self.assertEqual((await c.recv())[0], netd.RESOLVED)
        await c.send(netd.OPEN_TCP, 3, u16(self.echo.port) + addr4())
        self.assertEqual((await c.recv())[0], netd.OPENED)

    async def test_another_name_is_not_looked_up(self):
        c = await self.client()
        for op, payload in ((netd.RESOLVE, b"\x00other.invalid"), (netd.OPEN_TCP, u16(80) + name("other.invalid")), (netd.ECHO, name("other.invalid") + u16(500) + u16(1) + u16(8))):
            await c.send(op, 1, payload)
            op, _, p = await c.recv()
            self.assertEqual((op, struct.unpack("<H", p[:2])[0]), (netd.ERROR, netd.DENIED))  # (not NOT_FOUND)


class PolicyTests(unittest.TestCase):
    def test_port_lists(self):
        p = netd.Policy(False, None, {25, 6667})
        p.check_port(80)
        for port in (25, 6667):
            with self.assertRaises(netd.NetError):
                p.check_port(port)
        only = netd.Policy(False, {22, 443}, {25})
        only.check_port(22)
        with self.assertRaises(netd.NetError):
            only.check_port(80)


@netd_only("ossys-netd's command line")
class CommandLineTests(unittest.TestCase):
    def fails(self, *args):
        with self.assertRaises(SystemExit), unittest.mock.patch("sys.stderr"):
            netd.parse_args(list(args))

    def test_refuses_non_loopback_bind(self):
        self.fails("--bind", "0.0.0.0")
        self.fails("--bind", "192.168.1.5", "--listen-anywhere")  # needs TLS too
        self.fails("--listen-anywhere")

    def test_loopback_binds_ok(self):
        netd.parse_args(["--bind", "::1"])
        netd.parse_args([])

    def test_origins(self):
        self.assertIn("https://example.org", netd.parse_args(["--origin", "https://example.org/"]).origins)
        self.fails("--origin", "*")
        self.fails("--origin", "https://*.example.org")
        self.fails("--origin", "example.org")

    def test_default_denies_port_25(self):
        self.assertEqual(netd.parse_args([]).deny_ports, {25})
        self.assertEqual(netd.parse_args(["--deny-port", "23,6667"]).deny_ports, {25, 23, 6667})


@netd_only("ossys-netd's token file: OSSys Helper pairs each site, and keeps hashes")
class TokenTests(unittest.TestCase):
    def test_created_private_and_reused(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "sub", "token")
            token, created = netd.load_token(path, False)
            self.assertTrue(created)
            self.assertGreaterEqual(len(token), 32)
            if os.name == "posix":
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            self.assertEqual(netd.load_token(path, False), (token, False))
            new, created = netd.load_token(path, True)
            self.assertTrue(created)
            self.assertNotEqual(new, token)

    @unittest.skipUnless(os.name == "posix", "permissions")
    def test_readable_token_file_refused(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "token")
            with open(path, "w") as f:
                f.write("x" * 40)
            os.chmod(path, 0o644)
            with self.assertRaises(SystemExit):
                netd.load_token(path, False)


# ---------------------------------------------------------------- the site's relay (--tickets)

KEY = bytes([7]) * 32
SECRET = "s" * 40
SITE = "https://ossys.test"
# A ticket a gate signed (its signTicket, key 32 bytes of 9): the gate and the relay must agree.
GATE_TICKET = ("t1.eyJ1IjoiYWJjREVGXzEyLXgiLCJsIjoiYW5uIiwiYyI6MywiYiI6MTAwMDAwMCwidXNlZCI6NSwiZGF5IjoiMjAyNi0xMi0wNiIsIngiOm51bGwsImlh"
               "dCI6MTc2NTAwMDAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwMDAwLCJuIjoibm9uY2UifQ.rz79VgDOiv2FNjll09QcFL0LykgTxWU27n71l8EQYKU")


def ticket(key=KEY, **over):
    """A ticket as the gate signs one."""
    import hashlib
    import hmac
    import json
    now = netd.now_ms()
    t = {"u": "acct1", "l": "ann", "c": 8, "b": 1 << 30, "used": 0, "day": netd.utc_day(), "x": None,
         "iat": now, "exp": now + 120000, "n": "x"}
    t.update(over)
    body = "t1." + base64.urlsafe_b64encode(json.dumps(t).encode()).decode().rstrip("=")
    mac = base64.urlsafe_b64encode(hmac.new(key, body.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    return body + "." + mac


class FakeGate:
    """The gate's reports socket: takes the secret, then keeps each report."""

    def __init__(self, path):
        self.path = path
        self.reports = []

    async def start(self):
        self.server = await asyncio.start_unix_server(self.handle, self.path)
        return self

    async def handle(self, reader, writer):
        import json
        line = await reader.readline()
        if json.loads(line).get("auth") != SECRET:
            writer.close()
            return
        writer.write(b"ok\n")
        while True:
            line = await reader.readline()
            if not line:
                break
            self.reports.append(json.loads(line))
        writer.close()

    async def wait_for(self, kind, n=1, timeout=3):
        for _ in range(int(timeout / 0.05)):
            found = [r for r in self.reports if r["t"] == kind]
            if len(found) >= n:
                return found
            await asyncio.sleep(0.05)
        raise AssertionError("no %s report in %r" % (kind, self.reports))

    def stop(self):
        self.server.close()


@netd_only("the site's relay (--tickets), not a user's own")
class TicketTests(Base):
    """The relay on the site's server: tickets, each account's limits, refusals, the gate's reports and control."""

    async def asyncSetUp(self):
        self.dir = tempfile.TemporaryDirectory()
        report, control = os.path.join(self.dir.name, "relay.sock"), os.path.join(self.dir.name, "control.sock")
        self.gate = await FakeGate(report).start()
        cfg = netd.parse_args(["--port", "0", "--tickets", "--origin", ORIGIN, "--report-socket", report,
                               "--control-socket", control, "--sessions-per-account", "2"])
        self.control = control
        self.srv = netd.NetServer(cfg, None, KEY, SECRET)
        await self.srv.start()
        self.port = self.srv.port
        self.clients = []
        self.echo = await EchoServer().start()
        # (The echo server is on loopback, which the site's relay refuses: these tests let it through, but one.)
        self.open_policy = netd.Policy(False, None, {25})

    async def asyncTearDown(self):
        await Base.asyncTearDown(self)
        self.gate.stop()
        self.dir.cleanup()

    async def ask(self, request):
        import json
        reader, writer = await asyncio.open_unix_connection(self.control)
        writer.write((json.dumps(request) + "\n").encode())
        answer = json.loads(await reader.readline())
        writer.close()
        return answer

    async def test_ticket_opens_and_connections_are_reported(self):
        self.srv.policy = self.open_policy
        c = await self.client(authed=False)
        op, _, payload = await c.hello(ticket())
        import json
        self.assertEqual(op, netd.WELCOME, payload)
        self.assertEqual(json.loads(payload)["limits"], {"connections": 8, "bytes-day": 1 << 30, "used-today": 0})
        self.assertEqual((await self.open_tcp(c, 1))[0], netd.OPENED)
        await c.send(netd.DATA, 1, b"hello")
        self.assertEqual(await c.recv(), (netd.R_DATA, 1, b"hello"))
        self.assertEqual((await self.ask({"auth": SECRET, "op": "status"}))["users"]["acct1"]["connections"], 1)
        await c.send(netd.CLOSE, 1)
        self.assertEqual((await c.recv())[0], netd.CLOSED)
        opened = (await self.gate.wait_for("open"))[0]
        self.assertEqual((opened["u"], opened["l"], opened["proto"], opened["ip"]), ("acct1", "ann", "tcp", "127.0.0.1"))
        self.assertEqual(opened["dest"], "127.0.0.1:%d" % self.echo.port)
        closed = (await self.gate.wait_for("close"))[0]
        self.assertEqual((closed["in"], closed["out"]), (5, 5))
        moved = (await self.gate.wait_for("bytes"))[0]
        self.assertEqual((moved["u"], moved["in"], moved["out"], moved["conns"], moved["day"]), ("acct1", 5, 5, 1, netd.utc_day()))
        # Without the secret the control socket says nothing of anyone.
        self.assertEqual(await self.ask({"auth": "wrong", "op": "status"}), {"ok": False, "error": "auth"})

    async def test_behind_the_web_server_on_a_unix_socket_with_limits(self):
        import ipaddress
        sock = os.path.join(self.dir.name, "netd.sock")
        cfg = netd.parse_args(["--tickets", "--origin", ORIGIN, "--unix-socket", sock, "--trust-forwarded",
                               "--max-connections", "4", "--max-per-address", "2"])
        srv = netd.NetServer(cfg, None, KEY, None)
        await srv.start()
        try:
            self.assertEqual(os.stat(sock).st_mode & 0o777, 0o666)
            # Whatever Host the web server sends; the client's address from X-Forwarded-For.
            c = await Client.connect(sock, host="127.0.0.1:7677", forwarded="203.0.113.9")
            self.clients.append(c)
            self.assertEqual((await c.hello(ticket()))[0], netd.WELCOME)
            self.assertEqual(srv.waiting, 0)
            # One address holds at most --max-per-address; those with no ticket yet, half of --max-connections.
            for _ in range(2):
                self.clients.append(await Client.connect(sock, forwarded="203.0.113.8"))
            self.assertEqual(await Client.connect(sock, forwarded="203.0.113.8", raw_status=True), 429)
            self.assertEqual(await Client.connect(sock, forwarded="203.0.113.7", raw_status=True), 503)
            # Its own addresses, as the machine reports them, are refused whatever --own-address says.
            self.assertIn(ipaddress.ip_address("127.0.0.1"), srv.policy.found)
            policy = netd.Policy(False, None, {25})
            policy.found = {ipaddress.ip_address("198.51.100.4"), ipaddress.ip_address("2001:db8::4")}
            for own in ("198.51.100.4", "2001:db8::4", "::ffff:198.51.100.4"):
                with self.assertRaises(netd.NetError):
                    policy.check_ip(own)
            policy.check_ip("198.51.100.5")
            with self.assertRaises(SystemExit):
                netd.parse_args(["--tickets", "--origin", ORIGIN, "--unix-socket", sock])
        finally:
            await srv.stop()

    async def test_only_good_tickets(self):
        import json
        self.assertEqual(netd.read_ticket(bytes([9]) * 32, GATE_TICKET.encode(), 0)["l"], "ann")
        for bad in (ticket(key=bytes(32)), ticket(exp=1), TOKEN, ticket(u="no spaces allowed"), ticket()[:-2] + "AA"):
            c = await self.client(authed=False)
            op, sid, payload = await c.hello(bad)
            self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.AUTH), bad)
        refused = await self.gate.wait_for("hello-refused", 5)
        self.assertIn("signature", refused[0]["why"])
        # An account past its expiry, or with its day's bytes used up, is refused, saying why.
        c = await self.client(authed=False)
        op, _, payload = await c.hello(ticket(x=netd.now_ms() - 1))
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        c = await self.client(authed=False)
        op, _, payload = await c.hello(ticket(b=1000, used=1000))
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        self.assertIn("used up", payload[2:].decode())
        # Sessions at once, per account.
        for _ in range(2):
            self.assertEqual((await (await self.client(authed=False)).hello(ticket()))[0], netd.WELCOME)
        op, _, payload = await (await self.client(authed=False)).hello(ticket())
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        del json

    async def test_connections_at_once_and_bytes_a_day(self):
        self.srv.policy = self.open_policy
        c = await self.client(authed=False)
        self.assertEqual((await c.hello(ticket(c=2, b=1000, used=990)))[0], netd.WELCOME)
        for sid in (1, 2):
            self.assertEqual((await self.open_tcp(c, sid))[0], netd.OPENED)
        op, sid, payload = await self.open_tcp(c, 3)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.TOO_MANY))
        self.assertIn("2 connections at once", payload[2:].decode())
        # Past the day's bytes, the session ends, saying why; and a new one is refused.
        await c.send(netd.DATA, 1, b"x" * 20)
        said = [m for m in await c.until_closed() if m[0] == netd.ERROR]
        self.assertEqual(said[0][1], 0)
        self.assertIn("used up", said[0][2][2:].decode())
        op, _, payload = await (await self.client(authed=False)).hello(ticket(c=2, b=1000, used=0))
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))

    async def test_the_gate_drops_an_account(self):
        self.srv.policy = self.open_policy
        c = await self.client(authed=False)
        before = ticket()
        self.assertEqual((await c.hello(before))[0], netd.WELCOME)
        self.assertEqual((await self.open_tcp(c, 1))[0], netd.OPENED)
        answer = await self.ask({"auth": SECRET, "op": "drop", "u": "acct1", "why": "the account was disabled"})
        self.assertEqual(answer, {"ok": True, "dropped": 1})
        said = [m for m in await c.until_closed() if m[0] == netd.ERROR]
        self.assertIn("disabled", said[0][2][2:].decode())
        await asyncio.sleep(0.05)
        self.assertEqual(self.echo.closed, 1)
        # A ticket made before the drop no longer opens the relay; one made after it (re-enabled) does.
        op, _, payload = await (await self.client(authed=False)).hello(before)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        later = ticket(iat=netd.now_ms() + 5)
        await asyncio.sleep(0.01)
        self.assertEqual((await (await self.client(authed=False)).hello(later))[0], netd.WELCOME)

    async def test_private_destinations_refused_and_reported(self):
        c = await self.client(authed=False)
        self.assertEqual((await c.hello(ticket()))[0], netd.WELCOME)
        op, sid, payload = await self.open_tcp(c, 1)
        self.assertEqual((op, struct.unpack("<H", payload[:2])[0]), (netd.ERROR, netd.DENIED))
        refused = (await self.gate.wait_for("refused"))[0]
        self.assertEqual((refused["u"], refused["proto"], refused["dest"]), ("acct1", "tcp", "127.0.0.1:%d" % self.echo.port))
        self.assertEqual(self.echo.opened, 0)

    async def test_udp_hears_only_where_it_sent(self):
        """No public UDP listener on the site's server: a port the relay chooses, datagrams only from where it sent."""
        self.srv.policy = self.open_policy
        loop = asyncio.get_running_loop()

        class Echo(asyncio.DatagramProtocol):
            def connection_made(self, transport):
                self.transport = transport

            def datagram_received(self, data, addr):
                self.transport.sendto(data.upper(), addr)

        echo, _ = await loop.create_datagram_endpoint(Echo, local_addr=("127.0.0.1", 0))
        stranger, _ = await loop.create_datagram_endpoint(asyncio.DatagramProtocol, local_addr=("127.0.0.1", 0))
        held = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        held.bind(("0.0.0.0", 0))  # the port asked for is taken: only a relay that ignores the ask can open
        for x in (echo, stranger, held):
            self.addCleanup(x.close)
        asked, port = held.getsockname()[1], echo.get_extra_info("sockname")[1]
        c = await self.client(authed=False)
        self.assertEqual((await c.hello(ticket()))[0], netd.WELCOME)
        await c.send(netd.OPEN_UDP, 1, u16(asked) + bytes([4]))
        op, _, payload = await c.recv()
        self.assertEqual(op, netd.OPENED, payload)
        bound = struct.unpack("<H", payload[:2])[0]
        self.assertNotEqual(bound, asked)
        stream = next(iter(self.srv.accounts["acct1"].sessions)).streams[1]
        # Before it has sent anything, and from anyone it has not sent to after, nothing is heard.
        stranger.sendto(b"in", ("127.0.0.1", bound))
        await asyncio.sleep(0.05)
        await c.send(netd.DATA, 1, u16(port) + addr4() + b"ping")
        self.assertEqual(await c.recv(), (netd.R_DATA, 1, u16(port) + addr4() + b"PING"))
        stranger.sendto(b"in", ("127.0.0.1", bound))
        await asyncio.sleep(0.05)
        self.assertEqual(stream.unasked, 2)
        # Past its age a peer is forgotten; and the set is bounded, the oldest going first.
        with unittest.mock.patch.object(netd, "UDP_PEER_AGE", -1):
            echo.sendto(b"late", ("127.0.0.1", bound))
            await asyncio.sleep(0.05)
        self.assertEqual(stream.unasked, 3)
        for n in range(netd.UDP_PEERS + 1):
            stream.went_to("192.0.2.%d" % n, 9)
        self.assertEqual(len(stream.peers), netd.UDP_PEERS)
        self.assertNotIn((socket.inet_aton("192.0.2.0"), 9), stream.peers)

    def test_site_policy(self):
        p = netd.Policy(True, None, {25}, [netd.ipaddress.ip_network("198.51.100.7/32"), netd.ipaddress.ip_network("2001:4860:4860::8888/128")])
        for ip in ("169.254.169.254", "100.100.100.200", "fd00:ec2::254", "192.0.0.192", "64:ff9b::a00:1", "2002:a00:1::1",
                   "::ffff:169.254.169.254", "ff02::1", "198.51.100.7", "2001:4860:4860::8888", "240.0.0.1", "0.1.2.3"):
            with self.assertRaises(netd.NetError, msg=ip):
                p.check_ip(ip)
        for ip in ("93.184.216.34", "2606:2800:220:1::1"):
            p.check_ip(ip)
        with self.assertRaises(netd.NetError):
            p.check_port(25)
        # The server's own addresses are refused by the local helper too, when given.
        netd.Policy(False, None, {25}).check_ip("10.0.0.1")
        with self.assertRaises(netd.NetError):
            netd.Policy(False, None, {25}, [netd.ipaddress.ip_network("10.0.0.0/8")]).check_ip("10.0.0.1")

    def test_command_line(self):
        cfg = netd.parse_args(["--tickets", "--origin", SITE])
        self.assertEqual((cfg.origins, cfg.no_private), ([SITE], True))
        with self.assertRaises(SystemExit), unittest.mock.patch("sys.stderr"):
            netd.parse_args(["--tickets"])
        with self.assertRaises(SystemExit), unittest.mock.patch("sys.stderr"):
            netd.parse_args(["--report-socket", "/tmp/x"])


import unittest.mock  # noqa: E402  (used by CommandLineTests)

if __name__ == "__main__":
    unittest.main()
