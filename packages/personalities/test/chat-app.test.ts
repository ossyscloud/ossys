// !Chat's library (packages/apps/Internet/!Chat: chatlib.py, the core, and mattermost.py, its first protocol), run by
// Python on the whole stack in Node against a stand-in Mattermost of our own (fake-mattermost.ts): what a server sends
// made fit to show (hostile Markdown, links, pictures, file names), the way to a server chosen (the browser where the
// server allows this site's address, else the relay, else a plain explanation), signing in by token and by password
// with an MFA code, a channel read and posted to, and a post arriving by the WebSocket. Nothing goes to a real server.
//
// "The browser" here is the Net module's fetch as the relay stand-in gives it: a wrapper round Node's fetch that does
// what a browser does with CORS (sends the page's Origin, hides an answer whose Access-Control-Allow-Origin does not
// name it, and hides the headers not exposed).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { NodeRelay as FakeRelay } from "@ossys/modules/node";
import { FakeMattermost } from "./fake-mattermost.ts";
import { ETC } from "./net-helpers.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const SITE = "http://localhost:5173";
const SAFE = new Set(["cache-control", "content-language", "content-length", "content-type", "expires", "last-modified", "pragma"]);
const ANN_TOKEN = "anntokenanntokenanntoken01";

function browserFetch(): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const headers = new Headers(init?.headers as HeadersInit);
    headers.set("Origin", SITE);
    const r = await fetch(url, { ...init, headers, redirect: "follow" });
    const allowed = r.headers.get("access-control-allow-origin");
    if (allowed !== SITE && allowed !== "*") throw new TypeError("Failed to fetch");
    const exposed = (r.headers.get("access-control-expose-headers") ?? "").toLowerCase().split(/\s*,\s*/);
    const shown = new Headers();
    for (const [k, v] of r.headers) if (SAFE.has(k) || exposed.includes(k)) shown.set(k, v);
    return new Response(await r.arrayBuffer(), { status: r.status, statusText: r.statusText, headers: shown });
  };
}

function files(): Record<string, URL> {
  const f = pythonFiles({ ...ETC });
  for (const n of ["chatlib.py", "mattermost.py"]) f[`apps/Internet/!Chat/${n}`] = new URL(`../../apps/Internet/!Chat/${n}`, import.meta.url);
  return f;
}

async function python(s: Stack, script: string, timeout = 120_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(String.raw`import sys, time, json
sys.path.insert(0, "/apps/Internet/!Chat")
import chatlib as c, mattermost as mm
from ossys import net
def until(take, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        got = take()
        if got:
            return got
        time.sleep(0.05)
    raise SystemExit("timed out")
` + `${script}\n`));
  await f.value.dropAsync();
  return s.run("/bin/python /tmp/script.py", timeout);
}

/** A server with two people, a team, two channels and a post. */
async function server(config: ConstructorParameters<typeof FakeMattermost>[0]): Promise<FakeMattermost> {
  const fake = new FakeMattermost(config);
  await fake.start();
  const ann = fake.addUser("ann", "ann-pass", { token: ANN_TOKEN });
  const bob = fake.addUser("bob", "bob-pass", { mfa: "123456" });
  const team = fake.addTeam("staff", "Staff");
  const town = fake.addChannel(team.id, "town-square", "Town Square");
  fake.addChannel(team.id, "private-one", "Private one", "P", [ann.id]);
  fake.post(bob.id, town.id, "Welcome to **Town Square**, see https://example.org/x");
  return fake;
}

describe.skipIf(!pythonBuilt)("!Chat's library", () => {
  let s: Stack;
  let relay: FakeRelay;
  let open: FakeMattermost, closed: FakeMattermost;

  beforeAll(async () => {
    relay = new FakeRelay();
    relay.fetch = browserFetch();
    open = await server({ allowCorsFrom: SITE, corsExposedHeaders: "Token" });
    closed = await server({});
    s = await bootStack(files(), { net: relay.port(), options: [["network.token", relay.token]] });
  }, 120_000);
  afterAll(async () => { relay.kill(); await open.close(); await closed.close(); });

  it("makes hostile Markdown, links, pictures and file names fit to show", async () => {
    expect(await python(s, String.raw`
links = []
def link(url, label):
    links.append(url)
    return f'<a href="{len(links)}">{label}</a>'
r = lambda t, me="ann": c.render(t, link, me)
print(r("<script>alert(1)</script> <img src=x onerror=alert(1)> & \"q\""))
print(r("**bold** _it_ ~~gone~~ ` + "`<b>code</b>`" + String.raw` :+1: :nosuch: @ann @bob ~town"))
print(r("[click](javascript:alert(1)) [ok](https://example.org/a?b=1&c=2) [https://bank.example](https://evil.example/login)"))
print(r("<https://example.org/auto> www.example.com. and (https://example.org/p_(x))"))
print(r("![tracker](https://tracker.test/img.png) [x](data:text/html,hi) [y](//evil.test) [z](mailto:a@b.c)"))
print(r("https://xn--pple-43d.example/ and [here](https://\u0430pple.example/)"))
print(r("# Head\n> quoted <i>\n>> deeper\n\n- one\n- two\n  - inner\n1. first\n\n| a | b |\n|---|---|\n\n` + "```" + String.raw`\n<pre>raw</pre>\n` + "```" + String.raw`"))
print(links)
print(r("\u202eevil\u0007"), c.one_line("a\nb\u202e" + "x" * 300, 10))
# Long and deep: bounded, and quick.
t = time.monotonic()
for hostile in ("*" * 20000, "_a" * 10000, "[" * 5000 + "](" * 5000, "> " * 3000 + "deep", "- " * 4000 + "x", "**a " * 5000, "~~" * 9000, "` + "`" + String.raw`" * 9000, ":a" * 9000):
    out = r(hostile)
    assert "<script" not in out and len(out) < 400000, hostile[:10]
print("quick", time.monotonic() - t < 30, r("> " * 3000 + "deep").count("<blockquote>") <= c.DEPTH_MOST)
print([c.safe_name(n) for n in ("../../etc/passwd", ".hidden", "a\x00b\nc", "", "ok.png")])
png, svg = b"\x89PNG\r\n\x1a\n" + b"0" * 20, b"<svg xmlns='http://www.w3.org/2000/svg'/>"
print(c.picture_url(png)[:22], c.picture_url(svg), c.picture_url(b"<html>"), c.picture_url(b"GIF89a.."*2)[:21], c.picture_url(png * 99999))
print(c.check_server("chat.example.org/"), c.check_server("http://127.0.0.1:8065/api/v4"))
for bad in ("", "ftp://x", "https://u:p@x", "https://x/?q=1"):
    try:
        c.check_server(bad)
    except c.ChatError as e:
        print("refused", bool(str(e)))
`)).toBe(`<p>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;</p>
<p><strong>bold</strong> <em>it</em> <del>gone</del> <code>&lt;b&gt;code&lt;/b&gt;</code> \u{1F44D} :nosuch: <mark>@ann</mark> <b>@bob</b> <b>~town</b></p>
<p>click <a href="1">ok</a> <a href="2">https://evil.example/login</a></p>
<p><a href="3">https://example.org/auto</a> <a href="4">www.example.com</a>. and (<a href="5">https://example.org/p_(x)</a>)</p>
<p><a href="6">[picture: tracker]</a> x y z</p>
<p><a href="7">https://xn--pple-43d.example/ <small>[xn--pple-43d.example]</small></a> and <a href="8">here <small>[xn--pple-43d.example]</small></a></p>
<h3>Head</h3><blockquote><p>quoted &lt;i&gt;</p><blockquote><p>deeper</p></blockquote></blockquote><ul><li>one</li><li>two<ul><li>inner</li></ul></li></ul><ol><li>first</li></ol><pre>| a | b |
|---|---|</pre><pre><code>&lt;pre&gt;raw&lt;/pre&gt;</code></pre>
['https://example.org/a?b=1&c=2', 'https://evil.example/login', 'https://example.org/auto', 'https://www.example.com', 'https://example.org/p_(x)', 'https://tracker.test/img.png', 'https://xn--pple-43d.example/', 'https://\u0430pple.example/']
<p>evil</p> a b xxxxx\u2026
quick True True
['_.._etc_passwd', 'hidden', 'a b_c', 'attachment', 'ok.png']
data:image/png;base64, None None data:image/gif;base64 None
https://chat.example.org http://127.0.0.1:8065
refused True
refused True
refused True
refused True
`);
  }, 180_000);

  it("through the browser, where the server allows this site: token sign-in, a channel read, a post sent, and one arriving by the WebSocket", async () => {
    const out = await python(s, String.raw`
BASE = "${open.url}"
route = c.choose_route(BASE, mm.Mattermost.probe, origin="${SITE}")
print(route.http.route, route.note)
a = mm.Mattermost(BASE, route)
try:
    a.sign_in_token("not a token")
except c.ChatError as e:
    print("refused:", str(e)[:28])
try:
    a.sign_in_token("x" * 26)
except c.ChatError as e:
    print("refused:", str(e)[:31])
a.sign_in_token("${ANN_TOKEN}")
team = a.teams()[0]
chans = a.channels(team["id"])
print(a.me.name, team["name"], sorted((ch.name, ch.kind, ch.unread) for ch in chans))
town = next(ch for ch in chans if ch.handle == "town-square")
for p in a.posts(town.id):
    town.add(p)
print([(a.user(p.user).name, p.text) for p in town.posts.values()])
events = c.Events(lambda: a.open_events(lambda url: net.websocket(url, timeout=20))).start()
seen = []
def kinds(want):
    for item in events.take():
        if item[0] == "text":
            seen.append(a.event(item[1]))
        else:
            seen.append(c.Event(item[0]))
    return [e for e in seen if e.kind == want]
until(lambda: kinds("hello"))
print([e.kind for e in seen if e.kind != "other"], a.version)
# Bob signs in with his password (his account wants a code), and writes to the channel.
b = mm.Mattermost(BASE, c.Route(c.Http(BASE, "browser"), ""))
try:
    b.sign_in_password("bob", "bob-pass")
except c.ChatError as e:
    print("mfa", e.mfa, str(e)[:38])
b.sign_in_password("bob", "bob-pass", "123456")
b.send(town.id, "Hello @ann, from Bob")
got = until(lambda: kinds("post"))[0]
print(got.channel == town.id, a.user(got.user).name, got.post.text, a.me.id in got.mentions)
# Ann answers in a thread, reacts, and marks the channel read.
mine = a.send(town.id, "Hi Bob", root=got.post.id)
a.react(got.post.id, "+1")
until(lambda: kinds("reaction"))
print([p.text for p in a.thread(got.post.id)], mine.root == got.post.id)
a.mark_read(town.id)
until(lambda: kinds("viewed"))
print([(ch.name, ch.unread, ch.mentions) for ch in a.channels(team["id"]) if ch.id == town.id])
d = a.direct(b.me.id)
print(d.kind, d.name)
events.stop()
b.sign_out()
try:
    b.teams()
except c.SignedOut:
    print("signed out")
`);
    expect(out).toBe(`browser Connected to 127.0.0.1 by the browser.
refused: That is not a personal acces
refused: The server did not take that to
ann Staff [('Private one', 'private', 0), ('Town Square', 'public', 1)]
[('bob', 'Welcome to **Town Square**, see https://example.org/x')]
['open', 'reply', 'hello'] 10.11.0.fake
mfa True This account needs the code from its a
True bob Hello @ann, from Bob True
['Hello @ann, from Bob', 'Hi Bob'] True
[('Town Square', 0, 0)]
direct bob
signed out
`);
    // The browser's requests carried the page's Origin; the WebSocket was the browser's own.
    expect(open.seen.some((x) => x.startsWith(`GET /api/v4/users/me ${SITE}`))).toBe(true);
  }, 180_000);

  it("a server that does not allow this site: the relay (no Origin on its WebSocket); in the browser alone, a plain explanation", async () => {
    const out = await python(s, String.raw`
BASE = "${closed.url}"
try:
    c.choose_route(BASE, mm.Mattermost.probe, want="browser", origin="${SITE}")
except c.ChatError as e:
    print("AllowCorsFrom" in str(e), "${SITE}" in str(e), "Browser only" in str(e))
route = c.choose_route(BASE, mm.Mattermost.probe, origin="${SITE}")
print(route.http.route, route.note)
a = mm.Mattermost(BASE, route)
try:
    a.sign_in_password("ann", "wrong")
except c.ChatError as e:
    print("refused", e.mfa, str(e))
a.sign_in_password("ann", "ann-pass")
town = next(ch for ch in a.channels(a.teams()[0]["id"]) if ch.handle == "town-square")
events = c.Events(lambda: a.open_events(lambda url: net.websocket(url, headers={"User-Agent": c.USER_AGENT}, timeout=20))).start()
until(lambda: any(i[0] == "text" and a.event(i[1]).kind == "hello" for i in events.take()))
print(a.send(town.id, "through the relay").text)
events.stop()
`);
    expect(out).toBe(`True True True
relay 127.0.0.1 does not allow OSSys's address (${SITE}): going through the network helper.
refused False The server refused: Enter a valid email or username and/or password.
through the relay
`);
    // (Its WebSocket came by the relay, with no Origin; only the browser's pings carried this site's.)
    expect([...new Set(closed.origins)]).toEqual(["none"]);
    expect([...new Set(closed.seen.filter((x) => x.includes(SITE)))]).toEqual(["GET /api/v4/system/ping http://localhost:5173"]);
  }, 180_000);

  it("files up and down, only real pictures as thumbnails, and the event stream opened again after it is lost", async () => {
    const png = open.addFile("p.png", Buffer.from("full"), "image/png", Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(40)]));
    const svg = open.addFile("s.png", Buffer.from("full"), "image/png", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"));
    const big = open.addFile("b.png", Buffer.from("full"), "image/png", Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(400_000)]));
    const before = open.hellos;
    const running = python(s, String.raw`
BASE = "${open.url}"
a = mm.Mattermost(BASE, c.choose_route(BASE, mm.Mattermost.probe))
a.sign_in_token("${ANN_TOKEN}")
town = next(ch for ch in a.channels(a.teams()[0]["id"]) if ch.handle == "town-square")
fid = a.upload(town.id, "../notes.txt", b"hello file")
p = a.send(town.id, "with a file", file_ids=[fid])
print([(f.name, f.size, f.picture) for f in p.files], a.file_bytes(fid))
print(c.picture_url(a.thumbnail("${png.id}"))[:22], c.picture_url(a.thumbnail("${svg.id}")), c.picture_url(a.thumbnail("${big.id}")), a.thumbnail("../etc"))
events = c.Events(lambda: a.open_events(lambda url: net.websocket(url, timeout=20))).start()
got = []
def seen(kind):
    got.extend(i[0] for i in events.take())
    return got.count(kind)
until(lambda: seen("open") == 1)
print("open")
until(lambda: seen("lost") == 1, 60)
until(lambda: seen("open") == 2)
print([k for k in got if k != "text"])
events.stop()
`);
    // Once its stream is open, the server drops it, as a lost network would.
    await expect.poll(() => open.hellos, { timeout: 60_000 }).toBeGreaterThan(before);
    open.dropSockets();
    expect(await running).toBe("[('_notes.txt', 10, False)] b'hello file'\ndata:image/png;base64, None None None\nopen\n['open', 'lost', 'open']\n");
  }, 180_000);

  it("a password sign-in the browser cannot see the session of, and a token revoked meanwhile", async () => {
    const hidden = await server({ allowCorsFrom: SITE });
    try {
      const running = python(s, String.raw`
BASE = "${hidden.url}"
a = mm.Mattermost(BASE, c.choose_route(BASE, mm.Mattermost.probe))
try:
    a.sign_in_password("ann", "ann-pass")
except c.ChatError as e:
    print("CorsExposedHeaders" in str(e))
a.sign_in_token("${ANN_TOKEN}")
print(a.me.name)
def gone():
    try:
        a.teams()
    except c.SignedOut as e:
        return str(e)
print("signed out:", until(gone))
`);
      // Once it has signed in, the token is revoked on the server.
      await expect.poll(() => hidden.seen.filter((x) => x.startsWith("GET /api/v4/users/me")).length, { timeout: 60_000 }).toBeGreaterThan(0);
      hidden.tokens.delete(ANN_TOKEN);
      expect(await running).toBe("True\nann\nsigned out: Invalid or expired session, please login again.\n");
    } finally {
      await hidden.close();
    }
  }, 180_000);
});

describe.skipIf(!pythonBuilt)("!Chat with no relay", () => {
  let s: Stack;
  let closed: FakeMattermost;

  beforeAll(async () => {
    const relay = new FakeRelay();
    relay.up = false;
    relay.fetch = browserFetch();
    closed = await server({});
    s = await bootStack(files(), { net: relay.port(), options: [["network.mode", "Browser only"]] });
  }, 120_000);
  afterAll(async () => { await closed.close(); });

  it("says what the administrator can set, and that the network helper reaches any server", async () => {
    const out = await python(s, String.raw`
try:
    c.choose_route("${closed.url}", mm.Mattermost.probe, origin="${SITE}")
except c.ChatError as e:
    print(e)
`);
    expect(out).toMatch(/^Chat could not reach 127\.0\.0\.1\. From the browser: .*has not allowed OSSys's address \(http:\/\/localhost:5173\)\. .*AllowCorsFrom .*CorsExposedHeaders\. Its address is http:.* Through the network helper: there is none running \(start ossys-netd on your computer, see Configure > Network\)\. Through it any server can be reached, whatever its settings\.\n$/);
  }, 120_000);
});
