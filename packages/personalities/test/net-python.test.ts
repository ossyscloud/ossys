// Python's socket and urllib, ossys.net, and the network tools in the image (ping, host, nc,
// netstatus), through the whole stack in Node: over the fake relay (bridged to loopback
// servers here), and in the browser-only tier with a stand-in for fetch and the real service
// (programs/system/fetchd.c, started on demand by the Services module).
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { NodeRelay as FakeRelay, startWsServer } from "@ossys/modules/node";
import { ETC, loopbackServers } from "./net-helpers.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!pythonBuilt) throw new Error("Python is not built. Run: pnpm image");

function system(): Record<string, URL> {
  const files: Record<string, URL> = { "bin/bash": new URL("bin/bash", out), ...ETC };
  for (const tool of ["ping", "host", "nc", "netstatus"]) files[`bin/${tool}`] = new URL(`../../image/root/bin/${tool}`, import.meta.url);
  return pythonFiles(files);
}

async function python(s: Stack, script: string): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", 60_000);
}

describe("Python and the tools, through a relay", () => {
  let s: Stack;
  let relay: FakeRelay;
  let servers: Awaited<ReturnType<typeof loopbackServers>>;
  let web: Server;
  let webPort: number;

  beforeAll(async () => {
    relay = new FakeRelay();
    servers = await loopbackServers();
    web = createServer((req, res) => {
      if (req.url === "/chunked") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first ");
        setTimeout(() => res.end("second"), 20);
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`hello from ${req.url} via ${req.headers.host}`);
    });
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    webPort = (web.address() as { port: number }).port;
    s = await bootStack(system(), { net: relay.port(), options: [["network.token", relay.token]] });
  }, 120_000);
  afterAll(async () => { relay.kill(); await servers.close(); await new Promise((r) => web.close(r)); });

  it("socket: create_connection by name, sendall, recv", async () => {
    expect(await python(s, `
import socket
s = socket.create_connection(("echo.test", ${servers.tcp}))
s.sendall(b"hi from python")
print(s.recv(100))
print(s.getpeername())
s.settimeout(0.2)
try:
    s.recv(10)
except TimeoutError:
    print("timed out")
s.close()
`)).toBe(`b'hi from python'\n('127.0.0.1', ${servers.tcp})\ntimed out\n`);
  }, 60_000);

  it("getaddrinfo and gethostbyname go through the DNS address", async () => {
    expect(await python(s, `
import socket
print(socket.getaddrinfo("echo.test", 80, socket.AF_INET, socket.SOCK_STREAM)[0][4])
print(socket.gethostbyname("localhost"), socket.gethostbyname("echo.test"))
try:
    socket.getaddrinfo("nowhere.test", 80)
except socket.gaierror as e:
    print("gaierror", e.errno == socket.EAI_NONAME)
`)).toBe("('127.0.0.1', 80)\n127.0.0.1 127.0.0.1\ngaierror True\n");
  }, 60_000);

  it("urllib and http.client over plain HTTP", async () => {
    expect(await python(s, `
import urllib.request, http.client
print(urllib.request.urlopen("http://127.0.0.1:${webPort}/one").read().decode())
print(urllib.request.urlopen("http://echo.test:${webPort}/two").read().decode())
c = http.client.HTTPConnection("echo.test", ${webPort})
c.request("GET", "/chunked")
r = c.getresponse()
print(r.status, r.read().decode())
`)).toBe(`hello from /one via 127.0.0.1:${webPort}\nhello from /two via echo.test:${webPort}\n200 first second\n`);
  }, 60_000);

  it("UDP from Python", async () => {
    expect(await python(s, `
import socket
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
u.sendto(b"udp!", ("127.0.0.1", ${servers.udp}))
print(u.recvfrom(100))
`)).toBe(`(b'udp!', ('127.0.0.1', ${servers.udp}))\n`);
  }, 60_000);

  it("ossys.net.websocket and connect (asyncio): headers through the relay, text, a binary message larger than a call, close codes", async () => {
    const echo = await startWsServer();
    try {
      expect(await python(s, `
import asyncio, json
from ossys import net
url = "ws://127.0.0.1:${echo.port}"
with net.websocket(url + "/headers", protocols=["chat"], headers={"Origin": "https://example.test"}) as ws:
    print(ws.protocol, ws.carried_by, json.loads(ws.recv())["origin"])
    ws.send("h\u00e9llo")
    print(ws.recv())
    ws.send(bytes(range(256)) * 4096)
    big = ws.recv()
    print(type(big).__name__, len(big), big == bytes(range(256)) * 4096)
    try:
        ws.recv(timeout=0.2)
    except TimeoutError:
        print("timed out")
    ws.close(4001, "bye")
    print(list(ws), ws.close_code, ws.close_reason)
# A descriptor: selectors see it (no headers, so in Automatic mode the browser carries it).
import selectors, threading
with net.websocket(url + "/echo") as ws:
    sel = selectors.DefaultSelector()
    sel.register(ws, selectors.EVENT_READ)
    print(ws.carried_by, ws.fileno() > 2, sel.select(0.1))
    ws.send(b"sel")
    print(len(sel.select(5)), ws.recv())
    sel.close()
async def main():
    async with await net.connect(url + "/echo") as ws:
        # From here on the event loop waits, and no thread does.
        def no_threads(*args, **kwargs):
            raise AssertionError("a thread was asked for")
        asyncio.to_thread = no_threads
        before = threading.active_count()
        await ws.send("async")
        print(await ws.recv())
        later = asyncio.ensure_future(ws.recv())
        await asyncio.sleep(0.1)
        print(later.done())
        await ws.send(b"x" * 600000)
        got = await later
        print(type(got).__name__, len(got), threading.active_count() == before)
        await ws.close(4002)
        print([m async for m in ws], ws.close_code)
asyncio.run(main())
`)).toBe("chat relay https://example.test\nh\u00e9llo\nbytes 1048576 True\ntimed out\n[] 4001 bye\nbrowser True []\n1 b'sel'\nasync\nFalse\nbytes 600000 True\n[] 4002\n");
    } finally {
      await echo.close();
    }
  }, 60_000);

  it("host, ping, nc and netstatus", async () => {
    expect(await s.run("/bin/host echo.test", 60_000)).toBe("echo.test has address 127.0.0.1\n");
    expect(await s.run("/bin/host two.test", 60_000)).toBe("two.test has address 127.0.0.1\ntwo.test has IPv6 address ::1\n");
    expect(await s.run("/bin/host nowhere.test", 60_000)).toBe("Host nowhere.test not found: 3(NXDOMAIN)\nReturn code 1\n");
    const ping = await s.run("/bin/ping -c 2 -i 0.2 echo.test", 60_000);
    expect(ping).toMatch(/^PING echo\.test \(127\.0\.0\.1\) 56\(84\) bytes of data\.\n64 bytes from 127\.0\.0\.1: icmp_seq=1 ttl=57 time=[\d.]+ ms\n64 bytes from 127\.0\.0\.1: icmp_seq=2 ttl=57 time=[\d.]+ ms\n\n--- echo\.test ping statistics ---\n2 packets transmitted, 2 received, 0% packet loss, time \d+ms\nrtt min\/avg\/max\/mdev = [\d./]+ ms\n$/);
    expect(await s.run(`/bin/bash -c "echo hello over nc | /bin/nc echo.test ${servers.tcp}"`, 60_000)).toBe("hello over nc\n");
    expect(await s.run(`/bin/nc -z -v 127.0.0.1 ${servers.tcp}`, 60_000)).toMatch(/^Connection to 127\.0\.0\.1 \(127\.0\.0\.1\) \d+ port \[tcp\/\*\] succeeded!\n$/);
    expect(await s.run(`/bin/nc 127.0.0.1 ${servers.closed}`, 60_000)).toMatch(/^nc: connect to 127\.0\.0\.1 port \d+ \(tcp\) failed: Connection refused\nReturn code 1\n$/);
    const status = await s.run("/bin/netstatus", 60_000);
    expect(status).toMatch(/^Transport: relay\nMode: +Automatic\nRelay: +ws:\/\/127\.0\.0\.1:7677\/ossys-net\/1 \(fake-relay 0\.1\)\nFeatures: +tcp, udp, dns, icmp, websocket\nUsing fake-relay/);
  }, 120_000);

  it("Net in its worker: a signal ends a recv and a select, the socket stays whole; when the module goes, programs get errors at once", async () => {
    // A recv, then a select over the socket and a pipe (one wait in the kernel, part of it a call to Net's worker),
    // each ended by a signal from another process; afterwards the socket carries data as before, and select sees the pipe.
    expect(await python(s, `
import os, select, signal, socket, time
class Told(Exception): pass
def told(*a): raise Told()
signal.signal(signal.SIGUSR1, told)
s = socket.create_connection(("127.0.0.1", ${servers.tcp}))
me = os.getpid()
if os.fork() == 0:
    for _ in range(2):
        time.sleep(0.4)
        os.kill(me, signal.SIGUSR1)
    os._exit(0)
try:
    s.recv(100)
except Told:
    print("recv interrupted")
r, w = os.pipe()
try:
    select.select([s, r], [], [])
except Told:
    print("select interrupted")
os.wait()
s.sendall(b"still whole")
print(s.recv(100))
os.write(w, b"x")
print(select.select([s, r], [], [], 5)[0] == [r])
`)).toBe("recv interrupted\nselect interrupted\nb'still whole'\nTrue\n");
    // The module goes while a program waits in recv (killed here; its worker dying revokes the same way): the wait
    // ends at once with an error, as does anything else that program asks of the sockets it had.
    const f = await s.root.openAtAsync("tmp/waits.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import errno, socket
s = socket.create_connection(("127.0.0.1", ${servers.tcp}))
print("waiting", flush=True)
for what in (lambda: s.recv(100), lambda: s.sendall(b"x")):
    try:
        what()
    except OSError as e:
        print(errno.errorcode[e.errno], flush=True)
`));
    await f.value.dropAsync();
    await s.run('/bin/bash -c "/bin/python /tmp/waits.py > /tmp/waits.out 2>&1 &"', 60_000);
    const said = async () => {
      const o = await s.root.openAtAsync("tmp/waits.out", FsOpenFlags.read, 0);
      if (!o.ok) return "";
      const r = await o.value.readAsync(4096);
      await o.value.dropAsync();
      return r.ok ? new TextDecoder().decode(r.value) : "";
    };
    await expect.poll(said, { timeout: 30_000 }).toBe("waiting\n");
    await s.run("rmkill Net");
    // (Killed in good order the module closes its relay first, so the recv says the connection was reset; a death says ENETDOWN there too.)
    await expect.poll(said, { timeout: 10_000 }).toMatch(/^waiting\n(ECONNRESET|ENETDOWN)\nENETDOWN\n$/);
    // Loaded again, it serves programs started from then on, over a connection to the relay of its own.
    await s.run("rmload net");
    expect(await python(s, `
import socket
s = socket.create_connection(("127.0.0.1", ${servers.tcp}))
s.sendall(b"back")
print(s.recv(100))
`)).toBe("b'back'\n");
  }, 120_000);

  it("a program that outlives the module: its listener answers with an errno, and it opens new sockets once the module is back", async () => {
    const f = await s.root.openAtAsync("tmp/outlives.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`
import errno, os, select, socket, threading, time
from ossys import net as onet
onet.status()
def name(f):
    try:
        return f()
    except OSError as e:
        return errno.errorcode[e.errno]
def fresh():
    n = socket.create_connection(("echo.test", ${servers.tcp}))
    n.sendall(b"again")
    r = n.recv(100)
    n.close()
    return r
def local(path):
    l = socket.socket(socket.AF_UNIX)
    l.bind(path)
    l.listen(1)
    c = socket.socket(socket.AF_UNIX)
    c.connect(path)
    a, _ = l.accept()
    c.sendall(b"u")
    return a.recv(1)
back = threading.Event()
said = []
def other():
    said.append(name(fresh))
    back.wait()
    said.append(name(fresh))
t = threading.Thread(target=other)
t.start()
l = socket.socket(socket.AF_UNIX)
l.bind("/tmp/gone.sock")
l.listen(1)
d = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
d.bind("/tmp/gone.dgram")
s = socket.create_connection(("127.0.0.1", ${servers.tcp}))
while not said:
    time.sleep(0.05)
print("waiting", flush=True)
print("accept", name(l.accept), flush=True)
p = select.poll()
p.register(l, select.POLLIN)
print("poll", [bool(e & select.POLLERR) for _, e in p.poll(1000)], flush=True)
print("select", name(lambda: [len(x) for x in select.select([l, d], [], [], 1)]), flush=True)
print("name", name(l.getsockname), flush=True)
print("datagram", name(lambda: d.recv(10)), flush=True)
print("close", name(l.close), name(d.close), flush=True)
print("gone", name(socket.socket), name(lambda: local("/tmp/away.sock")), flush=True)
while not os.path.exists("/tmp/back"):
    time.sleep(0.05)
print("new", name(fresh), flush=True)
back.set()
t.join()
print("thread", said, flush=True)
print("local", name(lambda: local("/tmp/new.sock")), flush=True)
print("old", name(lambda: s.sendall(b"x")), name(s.close), flush=True)
print("ossys", name(lambda: type(onet.status()).__name__), flush=True)
`));
    await f.value.dropAsync();
    await s.run('/bin/bash -c "/bin/python /tmp/outlives.py > /tmp/outlives.out 2>&1 &"', 60_000);
    const said = async () => {
      const o = await s.root.openAtAsync("tmp/outlives.out", FsOpenFlags.read, 0);
      if (!o.ok) return "";
      const r = await o.value.readAsync(4096);
      await o.value.dropAsync();
      return r.ok ? new TextDecoder().decode(r.value) : "";
    };
    await expect.poll(said, { timeout: 30_000 }).toBe("waiting\n");
    await s.run("rmkill Net");
    const gone = "waiting\naccept ENETDOWN\npoll [True]\nselect [2, 0, 0]\nname /tmp/gone.sock\ndatagram ENETDOWN\nclose None None\ngone ENETDOWN ENETDOWN\n";
    await expect.poll(said, { timeout: 30_000 }).toBe(gone);
    await s.run("rmload net");
    await s.run('/bin/bash -c ": > /tmp/back"', 60_000);
    await expect.poll(said, { timeout: 30_000 }).toBe(`${gone}new b'again'\nthread [b'again', b'again']\nlocal b'u'\nold ENETDOWN None\nossys dict\n`);
  }, 120_000);
});

describe("Python and the tools, with the browser alone", () => {
  let s: Stack;
  const fetched: string[] = [];
  const sizes: string[] = [];

  beforeAll(async () => {
    const relay = new FakeRelay();
    relay.up = false;
    relay.fetch = async (url, init) => {
      fetched.push(`${init?.method ?? "GET"} ${url} ${JSON.stringify(init?.headers)}`);
      const u = new URL(url);
      if (u.pathname === "/size") {
        const body = init?.body as Uint8Array;
        sizes.push(`${body.length} ${body[0]} ${body.at(-1)}`);
        return new Response(String(body.length));
      }
      if (u.hostname === "cloudflare-dns.com") throw new TypeError("blocked");
      if (u.hostname === "dns.google") {
        const name = u.searchParams.get("name");
        if (name === "nowhere.example") return Response.json({ Status: 3 });
        return Response.json({ Status: 0, Answer: u.searchParams.get("type") === "A" ? [{ name: "pypi.org", type: 5, TTL: 60, data: "cname." }, { name: "cname", type: 1, TTL: 60, data: "151.101.0.223" }] : [] });
      }
      if (u.pathname === "/big") {
        let n = 0;
        return new Response(new ReadableStream({ pull(c) { if (n++ < 48) c.enqueue(new Uint8Array(65536).fill(n)); else c.close(); } }), { headers: { "content-type": "application/octet-stream" } });
      }
      if (u.pathname === "/echo") return new Response(init?.body ?? "", { status: 201, headers: { "content-type": "text/plain", "content-length": "999" } });
      if (init?.mode === "no-cors") { await new Promise((r) => setTimeout(r, 5)); throw new TypeError("blocked by COEP"); }
      if (url === "https://pypi.org/pypi/pip/json") return Response.json({ info: { name: "pip", version: "99.0" } });
      return new Response("not found", { status: 404, statusText: "Not Found" });
    };
    s = await bootStack({ ...system(), "bin/fetchd": new URL("../../../.cache/programs/system/fetchd.wasm", import.meta.url), "sys/services/fetch.json": new URL("../../image/root/sys/services/fetch.json", import.meta.url) },
      { net: relay.port(), options: [["network.mode", "Browser only"]] });
  }, 120_000);

  it("with the service not there, a name and a connection fail at once, saying which service is missing", async () => {
    expect(await s.run("/bin/host pypi.org", 60_000)).toMatch(/^host: pypi\.org could not be looked up: name-unavailable: .*the service Fetch \(\/bin\/fetchd\).* is not running/);
    // From here on it is declared (the Services module reads /sys/services when it is loaded), and the first connection starts it.
    const loaded = await s.kernel.load("services");
    if (!loaded.ok) throw new Error(loaded.error);
    await expect.poll(() => s.run("services Fetch")).toMatch(/^Fetch +0\.1\.0 +declared/m);
  }, 60_000);

  it("the service carries plain HTTP by fetch: headers of the program's own, a chunked body, a large response in pieces", async () => {
    expect(await python(s, `
import socket, urllib.request
c = socket.create_connection(("pypi.org", 443))
c.sendall(b"POST /echo HTTP/1.1\\r\\nHost: pypi.org:443\\r\\nUser-Agent: test\\r\\nAccept-Encoding: gzip\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n3\\r\\nabc\\r\\n")
c.sendall(b"2\\r\\nde\\r\\n0\\r\\n\\r\\n")
reply = b""
while (piece := c.recv(65536)): reply += piece
print(reply.split(b"\\r\\n")[0], b"content-length" in reply.lower(), b"Connection: close\\r\\n\\r\\nabcde" in reply)
with urllib.request.urlopen("http://pypi.org/big") as r:
    body = r.read()
print(r.status, len(body) == 48 * 65536, body[-1])
c = socket.create_connection(("pypi.org", 80)); c.sendall(b"EHLO there\\r\\n\\r\\n")
try: print(c.recv(100))
except OSError as e: print(e.errno)
`)).toBe("b'HTTP/1.1 201 Created' False True\n200 True 48\n95\n");
    expect(fetched.find((f) => f.startsWith("POST"))).toBe('POST https://pypi.org/echo [["User-Agent","test"]]');
    expect(fetched.some((f) => f.startsWith("GET http://pypi.org/big "))).toBe(true);
    expect(await s.run("/bin/netstatus", 60_000)).toMatch(/Last: what was sent to pypi\.org:80 is not an HTTP request, and anything else needs the ossys-netd helper/);
    expect(await s.run("services Fetch")).toMatch(/^Fetch +0\.1\.0 +running/m);
    // No such name: the answer of the service that could be reached.
    expect(await s.run("/bin/host nowhere.example", 60_000)).toMatch(/not found/);
  }, 120_000);

  it("a request body of 3 MiB reaches fetch whole, from a socket and from ossys.net", async () => {
    expect(await python(s, `
import socket, ossys.net
body = b"a" + bytes(3 * 1048576 - 2) + b"z"
c = socket.create_connection(("pypi.org", 80))
c.sendall(b"POST /size HTTP/1.1\\r\\nHost: pypi.org\\r\\nContent-Length: %d\\r\\n\\r\\n" % len(body) + body)
reply = b""
while (piece := c.recv(65536)): reply += piece
print(reply.split(b"\\r\\n")[0], reply.split(b"\\r\\n\\r\\n")[1])
print(ossys.net.http_request("PUT", "https://pypi.org/size", body=body).text())
`)).toBe("b'HTTP/1.1 200 OK' b'3145728'\n3145728\n");
    expect(sizes).toEqual(["3145728 97 122", "3145728 97 122"]);
  }, 120_000);

  it("ossys.net fetches https: URLs (PyPI's JSON API), and urlopen raises HTTPError", async () => {
    expect(await python(s, `
from ossys import net
import urllib.error
with net.urlopen("https://pypi.org/pypi/pip/json") as r:
    print(r.status, r.json()["info"]["version"], r.getheader("content-type"))
try:
    net.urlopen("https://pypi.org/pypi/nonexistent-package/json")
except urllib.error.HTTPError as e:
    print("HTTPError", e.code)
print(net.status()["transport"])
# (The ssl module needs a stream to the server: without the helper it fails at once, saying so.)
import time, urllib.request
t = time.monotonic()
try:
    urllib.request.urlopen("https://pypi.org/simple/pip/")
except urllib.error.URLError as e:
    print(e.reason.errno, "needs the ossys-netd helper" in str(e.reason), time.monotonic() - t < 5)
`)).toBe("200 99.0 application/json\nHTTPError 404\nbrowser\n95 True True\n");
  }, 60_000);

  it("host uses DNS over HTTPS; ping says it times HTTPS, not ICMP; nc to another port says the helper is needed", async () => {
    expect(await s.run("/bin/host pypi.org", 60_000)).toBe("pypi.org has address 151.101.0.223\n");
    const ping = await s.run("/bin/ping -c 2 -i 0.1 pypi.org", 60_000);
    expect(ping).toMatch(/^ping: no ICMP here \(Permission denied\): ICMP needs the ossys-netd helper \(see Configure > Network\)\.\nTiming HTTPS round trips to pypi\.org \(151\.101\.0\.223\) instead\. These are not ICMP echoes\.\nHTTPS round trip to pypi\.org: seq=1 time=[\d.]+ ms\nHTTPS round trip to pypi\.org: seq=2 time=[\d.]+ ms\n\n--- pypi\.org HTTPS round-trip statistics ---\n2 requests, 2 answered, 0% unanswered, time \d+ms\nround trip min\/avg\/max = [\d./]+ ms\n$/);
    expect(ping).not.toMatch(/icmp_seq|bytes from/);
    const nc = await s.run("/bin/nc pypi.org 22", 60_000);
    expect(nc).toMatch(/^nc: connect to pypi\.org port 22 \(tcp\) failed: Network unreachable\nnc: Browser only: .*needs the ossys-netd helper/);
    expect(await s.run("/bin/netstatus", 60_000)).toMatch(/^Transport: browser\nMode: +Browser only\n/);
    // getaddrinfo through musl, answered over DNS over HTTPS.
    expect(await python(s, `import socket\nprint(socket.gethostbyname("pypi.org"))`)).toBe("151.101.0.223\n");
    // The Net module goes and is loaded again while the service runs. The socket the service listened
    // on went with it, so the service ends; it is started again as its manifest says, listening with the new module.
    await s.run("rmkill Net");
    await s.run("rmload net");
    await expect.poll(() => s.run("/bin/host pypi.org", 60_000), { timeout: 30_000, interval: 500 }).toBe("pypi.org has address 151.101.0.223\n");
    expect(await s.run("services Fetch")).toMatch(/^Fetch +\S+ +running +\d+ +1 /m);
  }, 120_000);
});

describe("loopback TCP between programs here, with networking off", () => {
  let s: Stack;
  const tools = ["bin/curl", "usr/bin/wget", "bin/coreutils"].filter((t) => existsSync(new URL(t, out)));

  beforeAll(async () => {
    const files = system();
    for (const t of tools) files[t] = new URL(t, out);
    files["bin/sleep"] = new URL("bin/coreutils", out);
    s = await bootStack(files, { options: [["network.mode", "Off"]] });
  }, 120_000);

  it("Python: a server and a client on 127.0.0.1, localhost and ::1, port 0, poll, ECONNREFUSED once closed; localhost by getaddrinfo", async () => {
    expect(await python(s, `
import errno, select, socket, threading
for fam, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET, "localhost"), (socket.AF_INET6, "::1")):
    l = socket.socket(fam, socket.SOCK_STREAM)
    l.bind((host, 0))
    l.listen()
    port = l.getsockname()[1]
    def run():
        c, _ = l.accept()
        c.sendall(c.recv(100).upper())
        c.close()
    t = threading.Thread(target=run)
    t.start()
    c = socket.create_connection((host, port))
    c.sendall(b"hello")
    p = select.poll()
    p.register(c, select.POLLIN)
    ready = p.poll(5000)
    print(host, port >= 32768, bool(ready and ready[0][1] & select.POLLIN), c.recv(100))
    t.join()
    c.close()
    l.close()
    try:
        socket.create_connection(("127.0.0.1", port))
    except OSError as e:
        print("closed", errno.errorcode[e.errno])
print(socket.has_ipv6, [a[4][0] for a in socket.getaddrinfo("localhost", 80, type=socket.SOCK_STREAM)])
`)).toBe("127.0.0.1 True True b'HELLO'\nclosed ECONNREFUSED\nlocalhost True True b'HELLO'\nclosed ECONNREFUSED\n::1 True True b'HELLO'\nclosed ECONNREFUSED\nTrue ['127.0.0.1', '::1']\n");
  }, 60_000);

  // (With no --bind, http.server takes getaddrinfo's first passive address, ::, which takes IPv4's connections too.)
  it.skipIf(tools.length < 3)("python -m http.server with no --bind, fetched by curl at localhost and [::1] and wget at 127.0.0.1", async () => {
    const f = await s.root.openAtAsync("tmp/serve.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`cd /tmp && echo served > page.txt
python -m http.server 8123 >/dev/null 2>&1 & srv=$!
for i in {1..100}; do curl -s --max-time 5 http://localhost:8123/page.txt && break; sleep 0.1; done
curl -s --max-time 5 'http://[::1]:8123/page.txt'
/usr/bin/wget -q -T 5 -t 1 -O - http://127.0.0.1:8123/page.txt
kill $srv; wait $srv 2>/dev/null; echo done
`));
    await f.value.dropAsync();
    expect(await s.run("/bin/bash /tmp/serve.sh", 60_000)).toBe("served\nserved\nserved\ndone\n");
  }, 60_000);
});
