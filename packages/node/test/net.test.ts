// The Node personality's networking on the whole stack in Node: net, dns, dgram and http over the Net
// module and the fake relay (packages/modules/src/node/relay.ts) to real servers on this machine; a server on a Unix
// socket; fetch, https and WebSocket through the Net module's http-request and WebSockets.
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeRelay } from "../../modules/src/node/relay.ts";
import { startWsServer } from "../../modules/src/node/ws-server.ts";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { loopbackServers } from "../../personalities/test/net-helpers.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/bash", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-net-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
let relay: NodeRelay;
let servers: Awaited<ReturnType<typeof loopbackServers>>;
let web: HttpServer;
let webPort = 0;

async function put(path: string, text: string): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}
async function node(name: string, code: string, args = "", timeout = 30_000): Promise<string> {
  await put(`home/${name}`, code);
  return s.run(`/usr/bin/node /home/${name} ${args}`, timeout);
}

describe.skipIf(!ready)("the Node personality's networking", () => {
  beforeAll(async () => {
    relay = new NodeRelay();
    servers = await loopbackServers();
    // A web server on this machine: echoes what it was asked, keeps connections alive, and sends one body chunked.
    web = createHttpServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d));
      req.on("end", () => {
        const body = Buffer.concat(parts).toString();
        if (req.url === "/chunked") { res.write("one,"); setTimeout(() => res.end("two"), 20); return; }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ method: req.method, url: req.url, body, te: req.headers["transfer-encoding"] ?? null, port: req.socket.remotePort, x: req.headers["x-test"] ?? null }));
      });
    });
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    webPort = (web.address() as { port: number }).port;
    // What the Net module's http-request reaches (the browser's fetch, here the relay's stand-in for it).
    relay.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.hostname === "nowhere.test") throw new TypeError("no such host");
      const body = init?.body ? new TextDecoder().decode(init.body as Uint8Array) : "";
      const headers = Object.fromEntries(new Headers(init?.headers as HeadersInit).entries());
      return new Response(JSON.stringify({ url, method: init?.method ?? "GET", body, auth: headers.authorization ?? null, size: body.length }), { status: u.pathname === "/missing" ? 404 : 200, headers: { "content-type": "application/json", "x-served": "yes" } });
    };
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/bash": new URL("bin/bash", out) };
    s = await bootStack(files, { net: relay.port(), options: [["network.token", relay.token]] });
    await s.run("*set NO_COLOR 1");
  }, 60_000);
  afterAll(async () => { relay?.kill(); await servers?.close(); web?.close(); });

  it("connects with net, looks names up with dns, sends with dgram, and says why what fails failed", async () => {
    const got = await node("tcp.js", `
const net = require("net"), dns = require("dns"), dgram = require("dgram");
const [tcp, udp, closed] = process.argv.slice(2).map(Number);
const c = net.connect(tcp, "127.0.0.1", () => { console.log("connected", c.remoteAddress, c.remotePort === tcp); c.end("hello over tcp"); });
let echoed = "";
c.setEncoding("utf8");
c.on("data", (d) => { echoed += d; });
c.on("close", (hadError) => {
  console.log("echoed", echoed, hadError);
  dns.lookup("echo.test", (err, address, family) => {
    console.log("lookup", err, address, family, net.isIP(address), net.isIPv6("::1"), net.isIP("nope"));
    dns.promises.resolve4("nowhere.test").catch((e) => {
      console.log("resolve4", e.code, e.syscall, e.hostname);
      const r = net.connect({ port: closed, host: "echo.test" });
      r.on("error", (e) => {
        console.log("refused", e.code, e.syscall, e.address, e.port === closed);
        const u = dgram.createSocket("udp4");
        u.on("message", (m, rinfo) => { console.log("udp", m.toString(), rinfo.port === udp, rinfo.address); u.close(); });
        u.send("ping over udp", udp, "127.0.0.1", (e) => { if (e) console.log("send failed", e); });
      });
    });
  });
});
`, `${servers.tcp} ${servers.udp} ${servers.closed}`);
    expect(got).toBe([
      "connected 127.0.0.1 true",
      "echoed hello over tcp false",
      "lookup null 127.0.0.1 4 4 true 0",
      "resolve4 ENOTFOUND queryA nowhere.test",
      "refused ECONNREFUSED connect 127.0.0.1 true",
      "udp ping over udp true 127.0.0.1",
      "",
    ].join("\n"));
  }, 60_000);

  it("http: get and post, chunked both ways, keep-alive reuses the connection", async () => {
    const got = await node("http.js", `
const http = require("http");
const port = Number(process.argv[2]);
const get = (path) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port, path, headers: { "x-test": "yes" } }, (res) => {
  let t = ""; res.setEncoding("utf8"); res.on("data", (d) => t += d); res.on("end", () => resolve({ res, t }));
}).on("error", reject));
(async () => {
  const a = await get("/first?q=1");
  const b = await get("/second");
  const ja = JSON.parse(a.t), jb = JSON.parse(b.t);
  console.log(a.res.statusCode, a.res.headers["content-type"], ja.method, ja.url, ja.x, jb.port === ja.port ? "same connection" : "new connection");
  const c = await get("/chunked");
  console.log(c.t, c.res.headers["transfer-encoding"]);
  const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/post" }, (res) => {
    let t = ""; res.on("data", (d) => t += d); res.on("end", () => { const j = JSON.parse(t); console.log(j.method, j.body, j.te); });
  });
  req.write("part one, ");
  req.end("part two");
})();
`, String(webPort));
    expect(got).toBe("200 application/json GET /first?q=1 yes same connection\none,two chunked\nPOST part one, part two chunked\n");
  }, 60_000);

  it("serves on a Unix socket: net and http, client and server in one program; and on a TCP port", async () => {
    const got = await node("unix.js", `
const net = require("net"), http = require("http"), fs = require("fs");
const srv = net.createServer((c) => { c.on("data", (d) => c.end("echo:" + d)); });
srv.listen("/tmp/echo.sock", () => {
  console.log("listening", srv.address(), fs.statSync("/tmp/echo.sock").isSocket());
  const c = net.connect("/tmp/echo.sock", () => c.write("hi"));
  c.on("data", (d) => console.log(String(d)));
  c.on("close", () => srv.close(() => {
    console.log("closed", fs.existsSync("/tmp/echo.sock"));
    const web = http.createServer((req, res) => { let b = ""; req.on("data", (d) => b += d); req.on("end", () => res.end(req.method + " " + req.url + " " + b)); });
    web.listen("/tmp/web.sock", () => {
      const req = http.request({ socketPath: "/tmp/web.sock", method: "PUT", path: "/thing" }, (res) => {
        let t = ""; res.on("data", (d) => t += d); res.on("end", () => { console.log(res.statusCode, t, res.headers.connection); web.close(); });
      });
      req.end("body");
    });
  }));
});
const tcp = net.createServer().listen(8080, () => { console.log("tcp", tcp.address().port); tcp.close(); });
`);
    expect(got).toBe("listening /tmp/echo.sock true\ntcp 8080\necho:hi\nclosed false\n200 PUT /thing body keep-alive\n");
  }, 60_000);

  it("serves on loopback TCP: fetch and http.get from the same program and from another, net on [::] reached by 127.0.0.1", async () => {
    await put("home/client.mjs", `
const r = await fetch(\`http://127.0.0.1:\${process.argv[2]}/c\`);
console.log(r.status, await r.text());
`);
    const got = await node("loop.js", `
const http = require("http"), net = require("net");
const { execFile } = require("child_process");
const get = (url) => new Promise((ok) => http.get(url, (res) => { let t = ""; res.on("data", (d) => t += d); res.on("end", () => ok(res.statusCode + " " + t)); }));
const srv = http.createServer((req, res) => res.end(req.method + " " + req.url + " from " + req.socket.remoteFamily));
srv.listen(0, "localhost", async () => {
  const { address, family, port } = srv.address();
  console.log(address, family, port >= 32768);
  console.log(await (await fetch("http://localhost:" + port + "/a")).text());
  console.log(await get("http://127.0.0.1:" + port + "/b"));
  process.stdout.write(await new Promise((ok) => execFile("/usr/bin/node", ["/home/client.mjs", String(port)], (e, out) => ok(e ? String(e) : out))));
  const echo = net.createServer((c) => c.pipe(c)).listen(0, () => {
    const a = echo.address();
    const c = net.connect(a.port, () => c.end("echo"));
    let t = ""; c.on("data", (d) => t += d);
    c.on("close", () => { console.log(a.address, a.family, t, c.remoteAddress); echo.close(); srv.closeAllConnections(); srv.close(() => console.log("closed")); });
  });
});
`);
    expect(got).toBe("127.0.0.1 IPv4 true\nGET /a from IPv4\n200 GET /b from IPv4\n200 GET /c from IPv4\n:: IPv6 echo 127.0.0.1\nclosed\n");
  }, 60_000);

  it("fetch, https and WebSocket go through the Net module; tls.connect to a name that is not there fails as Node does", async () => {
    const ws = await startWsServer();
    try {
      const got = await node("web.mjs", `
import https from "node:https";
import tls from "node:tls";
const r = await fetch("https://api.test/thing?x=1", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { authorization: "Bearer t" } });
const j = await r.json();
console.log(r.status, r.headers.get("x-served"), j.method, j.url, j.body, j.auth);
const big = await (await fetch("https://api.test/big", { method: "PUT", body: "x".repeat(2 * 1024 * 1024) })).json();
console.log("big", big.size);
console.log("missing", (await fetch("https://api.test/missing")).status);
await fetch("https://nowhere.test/").catch((e) => console.log("failed", e.name, e.message));
await new Promise((resolve) => https.get("https://api.test/via-https", { headers: { authorization: "Basic x" } }, (res) => {
  let t = ""; res.on("data", (d) => t += d); res.on("end", () => { console.log("https", res.statusCode, JSON.parse(t).url, res.headers["x-served"]); resolve(); });
}));
const s = tls.connect(443, "example.test");
await new Promise((resolve) => s.on("error", (e) => { console.log("tls", e.code); resolve(); }));
const w = new WebSocket("ws://127.0.0.1:${ws.port}/echo");
w.onopen = () => { w.send("text message"); w.send(new Uint8Array([1, 2, 3])); };
w.binaryType = "arraybuffer";
let n = 0;
w.onmessage = (e) => { console.log("ws", typeof e.data === "string" ? e.data : [...new Uint8Array(e.data)].join(",")); if (++n === 2) w.close(1000, "done"); };
w.onclose = (e) => console.log("ws closed", e.code, e.wasClean);
`);
      expect(got).toBe([
        "200 yes POST https://api.test/thing?x=1 {\"a\":1} Bearer t",
        "big 2097152",
        "missing 404",
        "failed TypeError fetch failed",
        "https 200 https://api.test/via-https yes",
        "tls ENOTFOUND",
        "ws text message",
        "ws 1,2,3",
        "ws closed 1000 true",
        "",
      ].join("\n"));
    } finally { await ws.close(); }
  }, 60_000);
});
