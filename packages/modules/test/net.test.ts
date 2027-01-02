import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket as TcpSocket } from "node:net";
import { createSocket } from "node:dgram";
import { cpus, networkInterfaces } from "node:os";
import { createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FsOpenFlags, FsReadiness, NetReadiness, NetReceiveFlags, readCaller, Reader, writeCaller, Writer, type Client, type FsDescriptor, type FsFileswitch, type HelperPairing, type HelperUsage, type KernelCore, type KernelProcess, type NetLocal, type NetNetwork, type NetSocket, type NetWebsocket, type Stub, type TunnelTunnel, type TunnelTunnels } from "@ossys/abi";
import { Kernel, type NetPort, type WebSocketLike } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import net, { checkRelayAddress, shownAddress } from "../src/net.ts";
import servedfs, { atProblem } from "../src/servedfs.ts";
import { buildQuery, parseQuery } from "../src/net-dns.ts";
import { formatIp, parseIp } from "../src/net-types.ts";
import { control, keptOf, listOf, listRecordOf, parseConf, publicKeyOf, newKeyPair, recordOf, Tunnel, type Kept } from "../src/net-tunnel.ts";
import { clearKept, findKept, keepResponse } from "../src/net-keep.ts";
import { NodeRelay as FakeRelay, WINDOW } from "../src/node/relay.ts";
import { startWsServer, type WsServer } from "../src/node/ws-server.ts";
import { moduleWorkers } from "../src/node/workers.ts";

const utf8 = new TextEncoder();
const text = new TextDecoder();
const LOOP = Uint8Array.of(127, 0, 0, 1);

let host: TestHost;
let kernel: Kernel | undefined;
let client: Client;
/** The Net module's worker dying. */
let crash: (why: string) => void;
let api: NetNetwork;
let local: NetLocal;
let relay: FakeRelay;
const servers: Server[] = [];
const sockets: TcpSocket[] = [];

afterEach(async () => {
  await kernel?.kill("Net");
  kernel = undefined;
  relay?.kill();
  for (const s of sockets.splice(0)) s.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function boot(options: [string, string][] = [["network.token", "sesame"]], setup?: (r: FakeRelay) => void, way?: NetPort | ((r: FakeRelay) => NetPort), args = "") {
  relay = new FakeRelay();
  setup?.(relay);
  // Net runs as it does in the system, in a worker of its own: the relay and the fetch here are
  // carried to it (src/node/workers.ts), and the stored options are the host's, asked for as they are read.
  host = createTestHost({ net });
  host.net = typeof way === "function" ? way(relay) : way ?? relay.port();
  host.display.options = options;
  const workers = moduleWorkers(host.logs, () => host.net);
  host.startModule = (start, onCrash) => { crash = onCrash; return workers(start, onCrash); };
  kernel = new Kernel(host);
  expect(await kernel.load("net", args)).toMatchObject({ ok: true, value: { isolation: "worker" } });
  await kernel.install({
    manifest: { title: "Setup", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:net/network@0.2", "ossys:net/local@0.2", "ossys:kernel/process@0.2"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  api = await client.lookupAsync<NetNetwork>("ossys:net/network@0.2");
  local = await client.lookupAsync<NetLocal>("ossys:net/local@0.2");
}

/** A loopback TCP server; `serve` gets each connection. Returns its port. */
async function server(serve: (s: TcpSocket) => void): Promise<number> {
  const s = createServer((c) => { sockets.push(c); serve(c); });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}
const echoServer = () => server((c) => c.pipe(c));
const freePort = async () => { const p = await echoServer(); for (const v of servers.splice(-1)) await new Promise((r) => v.close(r)); return p; };

async function open(kind: "stream" | "datagram" | "icmp" = "stream"): Promise<NetSocket> {
  const r = await api.createSocketAsync(false, kind);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}
async function connected(port: number): Promise<NetSocket> {
  const s = await open();
  expect(await s.connectAsync({ ip: LOOP, port }, false)).toEqual({ ok: true, value: undefined });
  return s;
}
async function readAll(s: NetSocket): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (;;) {
    const r = await s.receiveAsync(65536, 0);
    if (!r.ok) throw new Error(r.error);
    if (r.value.length === 0) break;
    parts.push(r.value);
  }
  return Buffer.concat(parts);
}

describe("addresses, DNS messages and HTTP requests", () => {
  it("parses and writes IP addresses", () => {
    expect(formatIp(parseIp("10.0.0.1")!)).toBe("10.0.0.1");
    expect(formatIp(parseIp("::1")!)).toBe("::1");
    expect(formatIp(parseIp("2001:db8::8:0:1")!)).toBe("2001:db8::8:0:1");
    expect([...parseIp("::ffff:1.2.3.4")!.subarray(10)]).toEqual([0xff, 0xff, 1, 2, 3, 4]);
    expect(parseIp("1.2.3.256")).toBeNull();
    expect(parseIp("example.com")).toBeNull();
    expect(parseIp("1::2::3")).toBeNull();
  });

  it("reads DNS questions", () => {
    const q = parseQuery(buildQuery(0x1234, "www.example.com", 28))!;
    expect(q).toMatchObject({ id: 0x1234, name: "www.example.com", type: 28, klass: 1 });
  });

  it("allows ws:// only to this machine, and never shows a query", () => {
    expect(checkRelayAddress("ws://127.0.0.1:7677/ossys-net/1")).toBeNull();
    expect(checkRelayAddress("wss://relay.example/ossys-net/1")).toBeNull();
    expect(checkRelayAddress("ws://relay.example/x")).toMatch(/wss/);
    expect(checkRelayAddress("http://x")).toMatch(/ws:\/\//);
    expect(shownAddress("wss://u:p@relay.example/x?token=abc")).toBe("wss://relay.example/x?…");
  });
});

describe("a WireGuard tunnel's configuration (net-tunnel.ts)", () => {
  const k = (n: number) => Buffer.alloc(32, n).toString("base64");
  const conf = (extra = "") => `# from the server
[Interface]
PrivateKey = ${k(1)}
Address = 10.8.0.2/32, fd00::2/128
DNS = 10.8.0.1, corp.example
MTU = 1380
ListenPort = 51820
PostUp = iptables -A FORWARD
[Peer]
PublicKey = ${k(2)}
PresharedKey = ${k(3)}
Endpoint = vpn.example:51820
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25
${extra}`;

  it("reads a standard file, and says what it did not use; refuses what it cannot carry", () => {
    const r = parseConf(conf("Colour = blue"), null);
    if (typeof r === "string") throw new Error(r);
    expect(r.config).toMatchObject({ mtu: 1380, keepalive: 25, endpoint: "vpn.example:51820", dns: [Uint8Array.of(10, 8, 0, 1)] });
    expect(r.config.addresses.map((a) => `${formatIp(a.ip)}/${a.bits}`)).toEqual(["10.8.0.2/32", "fd00::2/128"]);
    expect(r.config.allowedIps.map((a) => `${formatIp(a.ip)}/${a.bits}`)).toEqual(["0.0.0.0/0", "::/0"]);
    expect(r.notes).toEqual([
      "DNS corp.example is not used: search domains are not kept",
      "ListenPort (line 7) is not used: OSSys does not listen for the peer: it always starts the handshake",
      "PostUp (line 8) is not used: scripts are not run",
      "Colour (line 15) is not a key of [Peer] that OSSys knows: ignored",
    ]);
    expect(parseConf(conf("[Peer]\nPublicKey = " + k(4)), null)).toBe("the file has more than one [Peer]: OSSys's tunnel has one peer");
    expect(parseConf(conf().replace(/PrivateKey.*\n/, ""), null)).toMatch(/^the file has no PrivateKey: press New key first/);
    const own = Uint8Array.from(Buffer.alloc(32, 9));
    const keyed = parseConf(conf().replace(/PrivateKey.*\n/, ""), own);
    expect(typeof keyed !== "string" && [keyed.config.privateKey[0], keyed.notes.at(-1)]).toEqual([9, "no PrivateKey in the file: the key made by New key is used"]);
    expect(parseConf(conf().replace(k(2), "short"), null)).toBe("PublicKey (line 10) is not a key: 44 characters of base64");
    // Hostile files: too large, a key named as an object's own property, numbers that are not plain digits.
    expect(parseConf(conf(`# ${"x".repeat(65536)}`), null)).toBe("the file is larger than 64 KiB: not a WireGuard configuration");
    const odd = parseConf(conf("Constructor = 1"), null);
    expect(typeof odd !== "string" && odd.notes.at(-1)).toBe("Constructor (line 15) is not a key of [Peer] that OSSys knows: ignored");
    expect(parseConf(conf().replace("0.0.0.0/0", "0.0.0.0/1e1"), null)).toBe('AllowedIPs (line 13): "0.0.0.0/1e1" is not an address with a prefix');
    expect(parseConf(conf().replace("MTU = 1380", "MTU = 0x564"), null)).toBe("MTU (line 6) is not a number");
  });

  it("routes AllowedIPs but never the machine's own addresses or the endpoint itself; IPv6 there is routed to be refused", () => {
    const r = parseConf(conf().replace("vpn.example", "192.0.2.1"), null);
    if (typeof r === "string") throw new Error(r);
    const t = Tunnel.make(r.config, { transport: async () => ({ ok: false, error: "network-down" }), log: () => {} }, {} as never);
    if (typeof t === "string") throw new Error(t);
    const routes = (a: string) => t.routes(parseIp(a)!);
    expect(["8.8.8.8", "10.8.0.1", "2001:db8::1", "192.0.2.1", "127.0.0.1", "127.0.0.53", "::1", "0.0.0.0"].map(routes)).toEqual([true, true, true, false, false, false, false, false]);
    expect([t.resolves, t.carries6]).toEqual([true, true]);
    void t.setOn(false);
    expect(routes("8.8.8.8")).toBe(false);
    t.close();
    // 0.0.0.0/0 and no IPv6 range: every IPv6 destination but the machine's own is routed to be refused; a range alone routes only itself.
    const only = (allowed: string) => { const c = parseConf(conf().replace("vpn.example", "192.0.2.1").replace("0.0.0.0/0, ::/0", allowed), null); if (typeof c === "string") throw new Error(c); const u = Tunnel.make(c.config, { transport: async () => ({ ok: false, error: "network-down" }), log: () => {} }, {} as never); if (typeof u === "string") throw new Error(u); return u; };
    for (const [allowed, want] of [["0.0.0.0/0", [true, true, false, false]], ["0.0.0.0/0, fd00::/8", [false, true, false, false]], ["10.0.0.0/8", [false, false, false, false]]] as const) {
      const u = only(allowed);
      expect(["2001:db8::1", "fd00::5", "::1", "::"].map((a) => u.routes(parseIp(a)!))).toEqual(want);
      expect(u.carries6).toBe(allowed.includes("fd00"));
      u.close();
    }
  });

  it("hands a program's HTTP request to an address the tunnel carries to the service Carrier, refuses a name it cannot look up, and elsewhere lets it go", async () => {
    const r = parseConf(conf().replace("vpn.example", "192.0.2.1").replace("0.0.0.0/0, ::/0", "10.0.0.0/8"), null);
    if (typeof r === "string") throw new Error(r);
    const logs: string[] = [];
    // A stand-in for the service on its socket: what Net wrote, and the frames it is to read.
    const frame = (type: string, body: string) => { const b = new TextEncoder().encode(body), f = new Uint8Array(5 + b.length); f[0] = type.charCodeAt(0); new DataView(f.buffer).setUint32(1, b.length, true); f.set(b, 5); return f; };
    const service = { keys: [] as string[], wrote: "", answers: [] as Uint8Array[], dropped: 0, refuse: false };
    const end = {
      writeAsync: async (b: Uint8Array) => { service.wrote += new TextDecoder().decode(b); return { ok: true, value: b.length }; },
      readAsync: async () => ({ ok: true, value: service.answers.shift() ?? new Uint8Array(0) }),
      dropAsync: async () => { service.dropped++; },
    };
    const local = { connect: async (key: string, _n: Uint8Array, _k: number, _w: boolean, caller: { kind: string }) => { service.keys.push(`${key} ${caller.kind}`); return service.refuse ? { ok: false, error: "access" } : { ok: true, value: { end } }; } };
    const t = Tunnel.make(r.config, { transport: async () => ({ ok: false, error: "network-down" }), log: (m) => logs.push(m) }, local as never);
    if (typeof t === "string") throw new Error(t);
    const names: Record<string, Uint8Array[]> = { "intranet.example": [Uint8Array.of(10, 1, 2, 3)], "example.com": [Uint8Array.of(93, 184, 215, 14)] };
    const resolve = async (h: string) => (names[h] ? { ok: true as const, value: names[h] } : { ok: false as const, error: "name-unavailable" as const });
    const road = (u: string) => t.road(u, resolve);
    expect(await Promise.all(["http://10.9.9.9/", "https://intranet.example/a", "http://[::ffff:10.0.0.1]/", "https://unknown.example/", "https://unknown.example/b", "https://example.com/", "http://127.0.0.1:8080/"].map(road)))
      .toEqual(["service", "service", "service", "refused", "refused", "browser", "browser"]);
    expect(logs.filter((l) => l.includes("HTTP request to unknown.example is refused: its name could not be looked up")).length).toBe(1);
    // The request as the service is given it (the connection's own headers left out, the fragment too), and its answer read.
    const caller = { id: 9, kind: "process" as const, name: "test", onInterrupt: () => () => {} };
    const ask = (over: object = {}) => t.carry({ method: "post", url: "https://intranet.example/a b?q=1#part", headers: [{ name: "X-One", value: " 1 " }, { name: "Accept-Encoding", value: "br" }, { name: "Host", value: "other" }, { name: "ossys-keep", value: "immutable" }], body: new Uint8Array(0), timeoutMs: 0, ...over }, new TextEncoder().encode("body"), caller);
    service.answers = [frame("H", "200\nhttps://intranet.example/final\nFine\nContent-Type: text/plain\nSet-Cookie: a=b\n"), frame("D", "hello "), frame("D", "there"), frame("F", "")];
    const got = await ask();
    if (!got.ok) throw new Error(got.error);
    expect(service.keys).toEqual(["@ossys-tunnel-http module"]);
    expect(service.wrote).toBe("Q\x31\0\0\0POST\nhttps://intranet.example/a%20b?q=1\nX-One: 1\nD\x04\0\0\0bodyF\0\0\0\0");
    expect({ ...got.value, reader: 0 }).toEqual({ status: 200, statusText: "Fine", url: "https://intranet.example/final", headers: [{ name: "content-type", value: "text/plain" }, { name: "set-cookie", value: "a=b" }], reader: 0 });
    expect(new TextDecoder().decode(await got.value.reader.bytes())).toBe("hello there");
    // Told not to follow a redirect (the model's requests: net-model.ts), it tells the service so first.
    service.wrote = "";
    service.answers = [frame("H", "302\nhttps://intranet.example/a\nFound\n"), frame("F", "")];
    const stay = await t.carry({ method: "GET", url: "https://intranet.example/a", headers: [], body: new Uint8Array(0), timeoutMs: 0 }, new Uint8Array(0), caller, false);
    expect([stay.ok && stay.value.status, service.wrote.slice(0, 6)]).toEqual([302, "N\0\0\0\0Q"]);
    service.keys.length = 1;
    // A header that would make another line is refused before anything is sent; the service's error is the answer, and logged; with no service it is refused.
    expect(await ask({ headers: [{ name: "X", value: "1\r\nEvil: 2" }] })).toEqual({ ok: false, error: "invalid" });
    expect(service.keys.length).toBe(1);
    service.answers = [frame("E", "connection-refused Failed to connect to intranet.example port 443")];
    expect(await ask()).toEqual({ ok: false, error: "connection-refused" });
    expect(logs.some((l) => l === "a program's HTTP request to intranet.example, made through the tunnel, failed: Failed to connect to intranet.example port 443")).toBe(true);
    service.refuse = true;
    expect(await ask()).toEqual({ ok: false, error: "network-unreachable" });
    expect(logs.some((l) => l.includes("the service Carrier (/bin/carrierd), which makes such requests through the tunnel, is not running"))).toBe(true);
    void t.setOn(false);
    expect(await road("http://10.9.9.9/")).toBe("browser");
    t.close();
  });

  it("an import while the tunnel is on leaves it on, swapped in one step", async () => {
    const text = conf().replace("vpn.example", "192.0.2.1");
    const net = { tunnel: null as Tunnel | null, forgetNames: () => {}, transport: async () => ({ ok: false as const, error: "network-down" as const }), log: () => {} };
    const c = control(net, {} as never);
    expect((await c.importConfig(text)).ok).toBe(true);
    expect(net.tunnel!.on).toBe(false);
    await c.setOn(true);
    const before = net.tunnel!;
    expect((await c.importConfig(text.replace("MTU = 1380", "MTU = 1300"))).ok).toBe(true);
    expect([net.tunnel !== before, net.tunnel!.on, net.tunnel!.config.mtu, before.on]).toEqual([true, true, 1300, false]);
    await c.setOn(false);
    expect((await c.importConfig(text)).ok && net.tunnel!.on).toBe(false);
    await c.clear();
  });

  it("refuses a peer key of small order (each one gives an all-zero shared secret), and says what a file means for names", async () => {
    const r = parseConf(conf().replace("vpn.example", "192.0.2.1"), null);
    if (typeof r === "string") throw new Error(r);
    const { privateKey } = generateKeyPairSync("x25519");
    const spki = (raw: Uint8Array) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]), format: "der", type: "spki" });
    for (const h of ["00", "01", "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", "ecff", "edff", "eeff"]) {
      const point = Uint8Array.from(Buffer.from(h.length === 4 ? h + "ff".repeat(29) + "7f" : h.padEnd(64, "0"), "hex"));
      for (const top of [0, 0x80]) {
        const k = point.slice();
        k[31]! |= top;
        expect(() => diffieHellman({ privateKey, publicKey: spki(k) })).toThrow(); // (OpenSSL refuses an all-zero result)
        expect(Tunnel.make({ ...r.config, publicKey: k }, { transport: async () => ({ ok: false, error: "network-down" }), log: () => {} }, {} as never)).toMatch(/point of small order/);
      }
    }
    const notes = (t: string) => { const c = parseConf(t, null); if (typeof c === "string") throw new Error(c); return c.notes; };
    expect(notes(conf().replace(/DNS.*\n/, "").replace("10.8.0.2/32, fd00::2/128", "10.8.0.2/32")).at(-1)).toMatch(/^AllowedIPs sends everything through the tunnel, but no DNS server is named: names are still looked up outside it, by the relay/);
    expect(notes(conf().replace("DNS = 10.8.0.1, corp.example", "DNS = fd00::1").replace("10.8.0.2/32, fd00::2/128", "10.8.0.2/32")).slice(-2)).toEqual([
      "DNS fd00::1 is never asked: it is an IPv6 address, and this tunnel does not carry IPv6 (that needs an IPv6 Address and an IPv6 range in AllowedIPs)",
      expect.stringMatching(/^AllowedIPs sends everything through the tunnel, but no DNS server it can reach is named/)]);
  });

  it("keeps a record of bytes, reads 1.4.0's JSON and writes it again so; one it cannot read holds the tunnel shut, refusing everything", async () => {
    const r = parseConf(conf().replace("vpn.example", "192.0.2.1"), null);
    if (typeof r === "string") throw new Error(r);
    const k: Kept = { config: r.config, on: true, key: Uint8Array.from(Buffer.alloc(32, 7)) };
    const bytes = recordOf(k);
    // (No key in it as base64: they are bytes.)
    expect(Buffer.from(bytes).includes(Buffer.from(Buffer.alloc(32, 1).toString("base64")))).toBe(false);
    expect(keptOf(bytes)).toEqual({ ...k, old: false });
    expect(() => keptOf(bytes.subarray(0, bytes.length - 1))).toThrow();
    const b = (u: Uint8Array) => Buffer.from(u).toString("base64");
    const old = JSON.stringify({ on: true, key: b(k.key!), config: { ...r.config, privateKey: b(r.config.privateKey), publicKey: b(r.config.publicKey), presharedKey: b(r.config.presharedKey),
      addresses: r.config.addresses.map((a) => ({ ip: b(a.ip), bits: a.bits })), allowedIps: r.config.allowedIps.map((a) => ({ ip: b(a.ip), bits: a.bits })), dns: r.config.dns.map(b) } });
    expect(keptOf(utf8.encode(old))).toEqual({ ...k, old: true });
    // Restored from 1.4.0's: set again as it was, and kept again as bytes.
    const logs: string[] = [];
    const net = { tunnel: null as Tunnel | null, forgetNames: () => {}, transport: async () => ({ ok: false as const, error: "network-down" as const }), log: (m: string) => logs.push(m) };
    const kept: (Kept | null)[] = [];
    const store = (load: () => Promise<(Kept & { old: boolean }) | "unreadable">) => ({ load, keep: async (x: Kept | null) => { kept.push(x && keptOf(recordOf(x))); } });
    expect(await control(net, {} as never, store(async () => keptOf(utf8.encode(old)))).restore()).toBe("");
    expect([net.tunnel!.on, net.tunnel!.blocked, kept.length, kept[0]?.config?.endpoint]).toEqual([true, "", 1, "192.0.2.1:51820"]);
    net.tunnel!.close();
    // Unreadable: shut. Every address but the machine's own is routed and refused, names and HTTP too; nothing is kept;
    // on, off and New key are refused; Forget clears it, and an import takes its place, on.
    const c = control(net, {} as never, store(async () => "unreadable"));
    expect(await c.restore()).toMatch(/^this browser keeps a WireGuard tunnel, but its configuration could not be read, so every address it might carry is refused/);
    const t = net.tunnel!;
    expect(["10.1.2.3", "2001:db8::1", "127.0.0.1", "::1"].map((a) => t.routes(parseIp(a)!))).toEqual([true, true, false, false]);
    expect(await t.openStream({ ip: Uint8Array.of(10, 1, 2, 3), port: 22 }, {} as never)).toEqual({ ok: false, error: "network-unreachable" });
    expect(await t.echo("", Uint8Array.of(8, 8, 8, 8), 1, 8, 100)).toEqual({ ok: false, error: "network-unreachable" });
    expect([t.resolves, await t.resolve("example.com"), await t.road("https://example.com/", async () => ({ ok: true, value: [] }))]).toEqual([true, { ok: false, error: "name-unavailable" }, "refused"]);
    expect(await t.status()).toMatchObject({ state: "failed", message: expect.stringMatching(/could not be read/) });
    expect([(await c.setOn(false)).ok, (await c.newKey()).ok, net.tunnel === t, kept.length]).toEqual([false, false, true, 1]);
    expect(logs.filter((l) => l.includes("refused, and everything else the tunnel might carry")).length).toBe(1);
    expect((await c.importConfig(conf().replace("vpn.example", "192.0.2.1"))).ok).toBe(true);
    expect([net.tunnel!.blocked, net.tunnel!.on, kept.length]).toEqual(["", true, 2]);
    await c.clear();
    expect([net.tunnel, kept.at(-1)]).toEqual([null, null]);
  });

  it("keeps several tunnels, one in use: a record an older OSSys reads and one of the others, no key shown, a session returning to the one chosen (ADR 0191)", async () => {
    const caller = { id: 5, kind: "process", name: "tunnel" } as never;
    const b64 = (n: number) => Buffer.alloc(32, n).toString("base64"), text = conf().replace("vpn.example", "192.0.2.1");
    // As loadKept gives it, through the bytes: the first record as an older OSSys would write it, and the second.
    let disk: { one: Uint8Array; list: Uint8Array | null } | null = null;
    const make = () => {
      const net = { tunnel: null as Tunnel | null, both: [] as boolean[], forgetNames: () => {}, transport: async () => ({ ok: false as const, error: "network-down" as const }), log: (m: string) => logs.push(m) };
      const store = { load: async () => disk && { ...keptOf(disk.one), ...(disk.list ? { list: listOf(disk.list) } : {}) }, keep: async (x: Kept | null) => { disk = x && { one: recordOf(x), list: x.list ? listRecordOf(x.list) : null }; } };
      return { net, c: control({ ...net, get tunnel() { return net.tunnel; }, set tunnel(t) { net.tunnel = t; }, replaced: (_w, both) => { net.both.push(both); } }, {} as never, store, (summary) => told.push(summary)) };
    };
    const logs: string[] = [], told: string[] = [];
    let { net, c } = make();
    // The one kept until now is the first of the list by itself, on as it was, with nothing written for it.
    const r = parseConf(text, null);
    if (typeof r === "string") throw new Error(r);
    disk = { one: recordOf({ config: r.config, on: true, key: null }), list: null };
    expect(await c.restore()).toBe("");
    expect(await c.kept()).toEqual([{ id: 1, name: "192.0.2.1", endpoint: "192.0.2.1:51820", chosen: true }]);
    expect(net.tunnel!.on).toBe(true);
    // One more: nothing in force changes. Names are one line, one tunnel's each; a text with no key has one made.
    const was = net.tunnel;
    const second = await c.add("Office", text.replace("192.0.2.1", "198.51.100.1").replace(/PrivateKey.*\n/, ""), caller), third = await c.add("office", text, caller);
    if (!second.ok || !third.ok) throw new Error(JSON.stringify([second, third]));
    expect([second.value.name, third.value.name, net.tunnel === was, second.value.notes.some((n) => n.includes("a new key pair was made"))]).toEqual(["Office", "office 2", true, true]);
    expect([(await c.add("two\nlines", text, caller)).ok, (await c.rename(third.value.id, "OFFICE")).ok, (await c.rename(third.value.id, "Home")).ok]).toEqual([false, false, true]);
    // What is shown of one has no key in it, and given back changes nothing: both keys are kept, and said to be.
    const shown = await c.text(third.value.id);
    if (!shown.ok) throw new Error(shown.error);
    expect([shown.value.includes("PrivateKey"), shown.value.includes("PresharedKey"), shown.value.includes(b64(1))]).toEqual([false, false, false]);
    const key = await c.publicKeyOf(third.value.id);
    expect(await c.change(third.value.id, shown.value.replace("192.0.2.1", "192.0.2.3"), caller)).toMatchObject({ ok: true, value: expect.arrayContaining([expect.stringContaining("keeps the key it has")]) });
    expect([await c.publicKeyOf(third.value.id), (await c.kept())[2]!.endpoint]).toEqual([key, "192.0.2.3:51820"]);
    // Chosen: on, as the one before was; the one before closed, its keys kept in the list.
    expect(await c.choose(second.value.id, caller)).toMatchObject({ ok: false, error: expect.stringContaining("needs the ossys-netd helper") }); // (no relay here: in use, on, and refusing)
    expect([net.tunnel!.config.endpoint, net.tunnel!.on, was!.on, net.both.at(-1), told.at(-1)]).toEqual(["198.51.100.1:51820", true, false, true, "Another tunnel is in use"]);
    // An older OSSys finds the one in use in the record it knows, and what it writes there leaves the others be.
    expect(keptOf(disk!.one)).toMatchObject({ on: true, config: { endpoint: "198.51.100.1:51820" } });
    expect(listOf(disk!.list!).slots.map((x) => [x.name, x.config?.endpoint, x.config && b64(1) === Buffer.from(x.config.privateKey).toString("base64")]))
      .toEqual([["192.0.2.1", "192.0.2.1:51820", true], ["Office", undefined, null], ["Home", "192.0.2.3:51820", true]]);
    const older = keptOf(disk!.one);
    disk = { one: recordOf({ config: { ...older.config!, mtu: 1290 }, on: false, key: null }), list: disk!.list };
    net.tunnel!.close();
    ({ net, c } = make());
    expect(await c.restore()).toBe("");
    expect([(await c.kept()).map((t) => [t.name, t.chosen]), net.tunnel!.config.mtu, net.tunnel!.on]).toEqual([[["192.0.2.1", false], ["Office", true], ["Home", false]], 1290, false]);
    // A session over it: another cannot be chosen meanwhile, nor the one put aside forgotten; then the one chosen is back.
    await c.sessionKey();
    await c.setSession({ ...r.config, privateKey: new Uint8Array(0), presharedKey: new Uint8Array(0), endpoint: "203.0.113.4:1337" }, caller);
    expect([(await c.choose(1, caller)).ok, (await c.remove(second.value.id, caller)).ok, (await c.kept())[1]]).toEqual([false, false, { id: second.value.id, name: "Office", endpoint: "198.51.100.1:51820", chosen: true }]);
    await c.endSession(caller);
    expect([net.tunnel!.config.endpoint, net.tunnel!.on]).toEqual(["198.51.100.1:51820", false]);
    // Held shut: another may be chosen, and is on; the one that could not be read goes.
    net.tunnel!.close();
    net.tunnel = null;
    const shut = control(net, {} as never, { load: async () => ({ config: null, on: true, key: null, old: false, shut: true, list: listOf(disk!.list!) }), keep: async () => {} });
    expect(await shut.restore()).toMatch(/could not be read/);
    expect([(await shut.add("x", text, caller)).ok, (await shut.choose(1, caller)).ok, net.tunnel!.on, net.tunnel!.blocked, (await shut.kept()).map((t) => t.name)]).toEqual([false, false, true, "", ["192.0.2.1", "Home"]]);
    // The one in use forgotten: the first left is in use, off. The last: nothing is kept.
    await shut.clear();
    expect([(await shut.kept()).map((t) => [t.name, t.chosen]), net.tunnel!.on]).toEqual([[["Home", true]], false]);
    await shut.clear();
    expect([await shut.kept(), net.tunnel]).toEqual([[], null]);
    // No key in what was logged.
    expect(logs.join("\n")).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });

  it("a session: an application's tunnel set in one step, the user's own put aside, kept with it and put back; the ticket kept apart", async () => {
    const r = parseConf(conf().replace("vpn.example", "192.0.2.1"), null);
    if (typeof r === "string") throw new Error(r);
    const logs: string[] = [], told: string[] = [], kept: (Kept | null)[] = [];
    const caller = { id: 5, kind: "process", name: "PIA" } as never;
    const make = (load: Kept | null) => {
      const net = { tunnel: null as Tunnel | null, forgetNames: () => {}, transport: async () => ({ ok: false as const, error: "network-down" as const }), log: (m: string) => logs.push(m) };
      return { net, c: control(net, {} as never, { load: async () => load && { ...load, old: false }, keep: async (x) => { kept.push(x && keptOf(recordOf(x))); } }, (summary) => told.push(summary)) };
    };
    const { net, c } = make(null);
    const theirs = (endpoint = "198.51.100.4:1337"): Parameters<typeof c.setSession>[0] => ({ ...r.config, privateKey: new Uint8Array(0), presharedKey: new Uint8Array(0), publicKey: new Uint8Array(32).fill(8), endpoint, addresses: [{ ip: Uint8Array.of(10, 4, 0, 9), bits: 32 }], allowedIps: [{ ip: new Uint8Array(4), bits: 0 }] });
    expect((await c.importConfig(conf().replace("vpn.example", "192.0.2.1"))).ok).toBe(true);
    // No key made for it, or one of the caller's own: refused, and nothing is changed.
    expect((await c.setSession(theirs(), caller)).ok).toBe(false);
    const key = await c.sessionKey();
    expect((await c.setSession({ ...theirs(), privateKey: new Uint8Array(32).fill(9) }, caller)).ok).toBe(false);
    expect((await c.setSession({ ...theirs(), publicKey: new Uint8Array(32) }, caller)).ok).toBe(false);
    expect([net.tunnel!.config.endpoint, net.tunnel!.on, (await c.session()).active]).toEqual(["192.0.2.1:51820", false, false]);
    // (No relay here: the handshake cannot start, which is said; the session is in force and refuses what it carries.)
    expect(await c.setSession(theirs(), caller)).toMatchObject({ ok: false });
    expect(await c.session()).toEqual({ active: true, aside: "192.0.2.1:51820", forward: 0, taken: 0 });
    expect([net.tunnel!.on, net.tunnel!.routes(Uint8Array.of(8, 8, 8, 8)), net.tunnel!.routes(Uint8Array.of(198, 51, 100, 4)), key.ok && key.value === await c.publicKey()]).toEqual([true, true, false, true]);
    expect((await c.newKey()).ok).toBe(false);
    expect((await c.setForward(80, caller)).ok).toBe(false);
    await c.keepTicket(Uint8Array.of(1, 2, 3));
    // Registered anew: the user's own stays the one put aside. Started again from what was kept: as it was.
    await c.sessionKey();
    await c.setSession(theirs("198.51.100.5:1337"), caller);
    const last = kept.at(-1)!;
    expect(last).toMatchObject({ on: true, session: true, aside: { on: false, config: { endpoint: "192.0.2.1:51820" } }, ticket: Uint8Array.of(1, 2, 3) });
    net.tunnel!.close();
    const again = make(last);
    expect(await again.c.restore()).toBe("");
    expect([again.net.tunnel!.config.endpoint, again.net.tunnel!.on, (await again.c.session()).aside, [...await again.c.ticket()]]).toEqual(["198.51.100.5:1337", true, "192.0.2.1:51820", [1, 2, 3]]);
    // Ended: the user's own is back, off as it was, with its key; the ticket stays until it is forgotten.
    expect((await again.c.endSession(caller)).ok).toBe(true);
    expect([again.net.tunnel!.config.endpoint, again.net.tunnel!.on, again.net.tunnel!.config.privateKey[0]]).toEqual(["192.0.2.1:51820", false, 1]);
    expect(kept.at(-1)).toEqual({ config: again.net.tunnel!.config, on: false, key: null, ticket: Uint8Array.of(1, 2, 3), old: false });
    expect(told).toEqual(["The tunnel's configuration was set", "The tunnel's configuration was set", "The application's tunnel ended"]);
    // An import while a session is in force replaces both; Forget forgets everything.
    await again.c.sessionKey();
    await again.c.setSession(theirs(), caller);
    expect((await again.c.importConfig(conf())).ok).toBe(true);
    expect(await again.c.session()).toMatchObject({ active: false, aside: "" });
    await again.c.clear();
    expect([kept.at(-1), (await again.c.ticket()).length]).toEqual([null, 0]);
  });

  it("makes key pairs here, and knows a private key's public key", async () => {
    const pair = await newKeyPair();
    if (typeof pair === "string") throw new Error(pair);
    expect(await publicKeyOf(pair.privateKey)).toBe(Buffer.from(pair.publicKey).toString("base64"));
  });
});

describe("kept downloads", () => {
  it("are each account's own: what one kept is not answered to another, nor cleared by it", async () => {
    // (The browser's Cache API, as far as net-keep.ts uses it.)
    const stores = new Map<string, Map<string, Response>>();
    const caches = {
      open: async (name: string) => {
        const m = stores.get(name) ?? stores.set(name, new Map()).get(name)!;
        return { match: async (url: string) => m.get(url)?.clone(), put: async (url: string, r: Response) => { m.set(url, r); }, delete: async (url: string) => m.delete(url) };
      },
      delete: async (name: string) => stores.delete(name),
    };
    (globalThis as { caches?: unknown }).caches = caches;
    try {
      const url = "https://example.test/private.json", body = new TextEncoder().encode("{}");
      await keepResponse("alice:5001", url, new Response(body), body, { immutable: true });
      expect(new TextDecoder().decode((await findKept("alice:5001", url, { immutable: true }))!.body)).toBe("{}");
      // (Before: one store for everyone, so bob had alice's.)
      expect(await findKept("bob:5002", url, { immutable: true })).toBeNull();
      expect(await clearKept("bob:5002")).toBe(0);
      expect(await findKept("alice:5001", url, { immutable: true })).not.toBeNull();
    } finally { delete (globalThis as { caches?: unknown }).caches; }
  });
});

const HELPER = new URL("../../../.cache/helper/ossys-helper", import.meta.url).pathname;
const HELPER_VERSION = readFileSync(new URL("../../../tools/ossys-helper/version", import.meta.url), "utf8").trim();
describe.skipIf(!existsSync(HELPER))("OSSys Helper (the program itself, tools/ossys-helper/build.sh)", () => {
  const dir = mkdtempSync("/tmp/ossys-helper-test-"), other = mkdtempSync("/tmp/ossys-helper-test-"), third = mkdtempSync("/tmp/ossys-helper-test-");
  afterAll(() => { for (const d of [dir, other, third]) rmSync(d, { recursive: true }); });
  let running: ReturnType<typeof spawn> | undefined, said = "";
  const type = (line: string) => running!.stdin!.write(`${line}\n`);
  const start = async (port: number, folder = dir) => {
    said = "";
    running = spawn(HELPER, ["--port", String(port), "--folder", folder], { stdio: ["pipe", "pipe", "ignore"] });
    running.stdout!.on("data", (d) => { said += String(d); });
    await expect.poll(() => said).toContain("listens on");
  };
  const stop = async () => { const p = running; running = undefined; if (p) { const gone = new Promise((r) => p.once("exit", r)); p.kill(); await gone; } };
  afterEach(stop);

  it("tells how busy the computer is, to the one program granted it, only with a yes of its own, and says why where it cannot", async () => {
    const port = await freePort();
    let open = 0;
    await boot([], undefined, (r) => ({ ...r.port(), webSocket: (url) => {
      const ws = new WebSocket(url.replace("7678", String(port)), { headers: { Origin: "https://ossys.test" } } as unknown as string[]);
      if (url.includes("usage")) { ws.addEventListener("open", () => { open++; }); ws.addEventListener("close", (e) => { if (e.code !== 1006) open--; }); }
      return ws as unknown as WebSocketLike;
    } }));
    let helper!: HelperPairing, usage!: HelperUsage;
    await kernel!.install({
      manifest: { title: "Pairer", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:helper/pairing@0.4", "ossys:helper/usage@0.3"] },
      init: async (ctx) => { helper = await ctx.lookup("ossys:helper/pairing@0.4") as never; usage = await ctx.lookup("ossys:helper/usage@0.3") as never; return {}; },
    });
    const why = () => usage.latestAsync(true).then((r) => (r.ok ? "a sample" : r.error));
    const turn = (job: string, on: boolean) => type(JSON.stringify({ do: "turn", job, on }));
    const provided = async () => (await helper.servicesAsync()).filter((s) => s.on).map((s) => s.title).join();
    const pair = async () => {
      expect(await helper.pairAsync()).toMatchObject({ ok: true });
      const outcome = helper.outcomeAsync();
      await new Promise((r) => setTimeout(r, 1600));
      type("yes");
      expect(await outcome).toEqual({ ok: true, value: undefined });
    };
    await start(port, third);
    expect(await why()).toBe("not-paired");
    // One pairing is for all that is on in the app, which is asked again at Refresh.
    turn("network", true);
    await pair();
    expect(await provided()).toBe("Network");
    expect(await helper.statusForAsync("usage")).toMatchObject({ paired: false });
    turn("usage", true);
    await expect.poll(async () => { await helper.refreshAsync(); return provided(); }).toBe("Network,Usage");
    // At once, whether or not there is a sample yet.
    expect(await why()).toBe("waiting");
    await expect.poll(why, { timeout: 5000 }).toBe("a sample");
    const s = await usage.latestAsync(false);
    if (!s.ok) throw new Error(s.error);
    expect(s.value).toMatchObject({ threads: cpus().length, memory: expect.any(BigInt), cards: [] });
    expect(s.value.processor).toBeLessThanOrEqual(100);
    expect(s.value.used > 0n && s.value.used < s.value.memory).toBe(true);
    expect(await helper.statusForAsync("usage")).toMatchObject({ paired: true, connected: true, message: `It answered: OSSys Helper ${HELPER_VERSION}.` });
    expect(open).toBe(1);
    // Turned off there, and on again; no longer allowed; closed.
    type('{"do":"turn","job":"usage","on":false}');
    await expect.poll(why, { timeout: 5000 }).toBe("off");
    type('{"do":"turn","job":"usage","on":true}');
    await expect.poll(why, { timeout: 20_000, interval: 250 }).toBe("a sample");
    const site = /"sites":\[\{"id":"(\w+)"/.exec(said)![1]!;
    type(JSON.stringify({ do: "allow", site, job: "usage", on: false }));
    await expect.poll(why, { timeout: 5000 }).toBe("not-allowed");
    type(JSON.stringify({ do: "allow", site, job: "usage", on: true }));
    await expect.poll(why, { timeout: 20_000, interval: 250 }).toBe("a sample");
    // Nobody asks: the connection is closed after ten seconds.
    expect(open).toBe(1);
    await expect.poll(() => open, { timeout: 14_000, interval: 250 }).toBe(0);
    await expect.poll(why, { timeout: 5000 }).toBe("a sample");
    await stop();
    await expect.poll(why, { timeout: 5000 }).toBe("away");
  }, 90_000);

  it("is paired at the user's word in its window, tried first, stood in for while it is away and used again when it is back; its port and the home network are kept from programs; forgotten", async () => {
    const port = await freePort();
    let tries = 0;
    await boot([["network.token", "sesame"]], undefined, (r) => {
      const p = r.port();
      return { ...p, webSocket: (url, protocols) => (new URL(url).port === "7678" ? (tries++, new WebSocket(url.replace("7678", String(port)), { headers: { Origin: "https://ossys.test" } } as unknown as string[]) as unknown as WebSocketLike) : p.webSocket(url, protocols)) };
    });
    let helper!: HelperPairing, tunnel!: TunnelTunnel;
    await kernel!.install({
      manifest: { title: "Pairer", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:helper/pairing@0.1", "ossys:tunnel/tunnel@0.4"] },
      init: async (ctx) => { helper = await ctx.lookup("ossys:helper/pairing@0.1") as never; tunnel = await ctx.lookup("ossys:tunnel/tunnel@0.4") as never; return {}; },
    });
    expect(await helper.pairAsync()).toMatchObject({ ok: false, error: expect.stringContaining("did not answer") });
    await start(port);
    type('{"do":"turn","job":"network","on":true}');
    const number = await helper.pairAsync();
    expect(number).toMatchObject({ ok: true });
    await expect.poll(() => said).toContain(`https://ossys.test, in a browser, asks to use this computer. It shows the number ${(number as { value: string }).value}`);
    const outcome = helper.outcomeAsync();
    await new Promise((r) => setTimeout(r, 1600));
    type("yes");
    expect(await outcome).toEqual({ ok: true, value: undefined });
    expect(await api.statusAsync()).toMatchObject({ transport: "relay", message: `Using OSSys Helper ${HELPER_VERSION} on this computer.` });
    expect(host.logs.join("\n")).not.toMatch(/[\w-]{43}/);
    // (A retry finds the tick as it was left.)
    type('{"do":"tick","job":"network","name":"computer","on":false}');
    await expect.poll(() => said).toContain('"computer":false');
    // This computer is not reached until the user ticks it, and what the app refuses no other relay is asked for.
    const echo = await echoServer(), before = relay.received.length;
    expect(await (await open()).connectAsync({ ip: LOOP, port: echo }, false)).toEqual({ ok: false, error: "access" });
    expect(relay.received.length).toBe(before);
    type('{"do":"tick","job":"network","name":"computer","on":true}');
    await expect.poll(() => said).toContain('"computer":true');
    await connected(echo);
    expect(await (await open()).connectAsync({ ip: LOOP, port: 7678 }, false)).toEqual({ ok: false, error: "access" });
    // Closed: what is opened next goes by the other relay, never waiting for this one.
    await stop();
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toMatch(/Using fake-relay.*OSSys Helper, on this computer, is not in use: OSSys Helper is not running/);
    const cost: number[] = [];
    for (let i = 0; i < 20; i++) { const t = performance.now(); await connected(echo); cost.push(performance.now() - t); }
    expect(Math.max(...cost)).toBeLessThan(200);
    if (process.env.OSSYS_TIMES) console.log("a connection with the app away, ms:", cost.map((c) => c.toFixed(1)).join(" "), "tries", tries);
    // Back: found without a reload, by the connections that go meanwhile.
    await start(port);
    await expect.poll(async () => { const at = relay.received.length; await connected(echo); return relay.received.length === at; }, { timeout: 8000, interval: 200 }).toBe(true);
    // With a tunnel on (whose service is not here), what it carries never goes outside it, whichever relay is beneath and as they change.
    const key = Buffer.alloc(32, 7).toString("base64");
    let outside = 0;
    // (To this machine by an address of its own: the loopback ones are never a tunnel's.)
    const mine = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)!.address, ip = parseIp(mine)!;
    const w = createServer((c) => { sockets.push(c); outside++; c.end(); });
    servers.push(w);
    await new Promise<void>((done) => w.listen(0, mine, done));
    const watched = (w.address() as { port: number }).port;
    expect(await tunnel.importConfigAsync(`[Interface]\nPrivateKey = ${key}\nAddress = 10.9.0.2/32\n[Peer]\nPublicKey = ${key}\nEndpoint = 192.0.2.1:51820\nAllowedIPs = ${mine}/32\n`)).toMatchObject({ ok: true });
    await tunnel.setOnAsync(true);
    // (They wait for the tunnel, which takes its time: begun, and left.)
    const all = async () => { for (let i = 0; i < 5; i++) { await (await open()).connectAsync({ ip, port: watched }, true); await new Promise((done) => setTimeout(done, 40)); } };
    await all();
    await Promise.all([all(), stop()]);
    await Promise.all([all(), start(port), helper.statusAsync()]);
    await api.statusAsync();
    await all();
    await new Promise((done) => setTimeout(done, 500));
    expect(outside).toBe(0);
    await tunnel.clearAsync();
    expect(await (await open()).connectAsync({ ip, port: watched }, false)).toMatchObject({ ok: true });
    await expect.poll(() => outside).toBe(1);
    // The site first, if the user says so.
    host.display.options = [["network.token", "sesame"], ["network.first", "The site"]];
    expect((await api.statusAsync()).message).toMatch(/Using fake-relay/);
    host.display.options = [["network.token", "sesame"]];
    // Another program on its port, or the app with this browser unknown to it, is not sent the token.
    await stop();
    await start(port, other);
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toMatch(/Using fake-relay.*not in use/);
    await stop();
    await start(port);
    // Its user's list of allowed addresses: OSSys is told, and with the app away nothing goes by another way, whatever is chosen, until the app
    // says that the list is off.
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toBe(`Using OSSys Helper ${HELPER_VERSION} on this computer.`);
    type('{"do":"list-add","job":"network","id":"127.0.0.1"}');
    type('{"do":"only","job":"network","on":true}');
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toContain("allows only the addresses on its list");
    await connected(echo);
    expect(await api.resolveAsync("other.example", 4)).toEqual({ ok: false, error: "access" });
    await stop();
    await expect.poll(() => api.statusAsync().then((x) => x.transport)).toBe("none");
    const heard = relay.received.length;
    for (const more of [[], [["network.first", "The site"]], [["network.mode", "Relay only"]], [["network.mode", "Browser only"]]] as [string, string][][]) {
      host.display.options = [["network.token", "sesame"], ...more];
      expect(await (await open()).connectAsync({ ip: LOOP, port: echo }, false)).toEqual({ ok: false, error: "network-down" });
      expect(await api.resolveAsync("other.example", 4)).toEqual({ ok: false, error: "name-unavailable" });
      expect(await api.websocketOpenAsync("wss://other.example/", [], [], 5000)).toMatchObject({ ok: false });
      expect((await api.statusAsync()).message).toContain("OSSys Helper allows only the addresses on its list, and is not there: start it");
    }
    expect(relay.received.length).toBe(heard);
    host.display.options = [["network.token", "sesame"]];
    await start(port);
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toContain("allows only the addresses on its list.");
    type('{"do":"only","job":"network","on":false}');
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toBe(`Using OSSys Helper ${HELPER_VERSION} on this computer.`);
    await stop();
    await expect.poll(() => api.statusAsync().then((x) => x.message)).toMatch(/Using fake-relay/);
    await start(port);
    expect(await helper.forgetAsync()).toEqual({ ok: true, value: undefined });
    await expect.poll(() => { type('{"do":"state"}'); return said; }).toContain('"sites":[]');
    expect((await api.statusAsync()).message).not.toContain("OSSys Helper");
  }, 60_000);
});

describe("Net over a relay", () => {
  it("says hello with the token and reports the relay's features", async () => {
    await boot();
    const s = await api.statusAsync();
    expect(s).toMatchObject({ transport: "relay", mode: "Automatic", relay: "ws://127.0.0.1:7677/ossys-net/1", relayName: "fake-relay 0.1", features: ["tcp", "udp", "dns", "icmp", "websocket"] });
    expect(relay.received[0]!.op).toBe(0x01);
    // The token is never logged.
    expect(host.logs.join("\n")).not.toContain("sesame");
  });

  it("with a wrong token: no relay (and Automatic falls back to the browser alone)", async () => {
    await boot([["network.token", "wrong"], ["network.mode", "Relay only"]]);
    const s = await api.statusAsync();
    expect(s.transport).toBe("none");
    expect(s.message).toMatch(/did not accept the token/);
    const sock = await open();
    expect(await sock.connectAsync({ ip: LOOP, port: 1 }, false)).toEqual({ ok: false, error: "access" });
    host.display.options = [["network.token", "wrong2"]];
    expect((await api.statusAsync()).transport).toBe("browser");
  });

  it("behind a sign-in gate with no relay named, uses the site's relay with a ticket for each connection", async () => {
    const ticket = `t1.${"e".repeat(40)}.${"m".repeat(43)}`;
    let asked = 0, allowed = true, busy = true;
    await boot([], (r) => {
      r.token = ticket;
      r.fetch = async (url) => {
        if (url !== "/gate/api/relay-ticket") return fetch(url);
        asked++;
        // (At first a proxy's 502 page, as while the gate restarts: not "no gate here", which would be kept ten minutes.)
        if (busy) { busy = false; return new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }); }
        return allowed
          ? Response.json({ ticket, url: "wss://ossys.test/ossys-relay", expires: Date.now() + 120_000 })
          : Response.json({ error: "This account does not use the site's relay (its admin decides).", networking: false }, { status: 403 });
      };
    });
    // Without a ticket the local helper is tried (refused here, so the browser alone); the next connection, once the
    // relay's second after a failure is over, asks again and takes the site's relay.
    expect((await api.statusAsync()).transport).toBe("browser");
    await expect.poll(() => api.statusAsync().then((t) => t.transport), { timeout: 4000, interval: 200 }).toBe("relay");
    expect(asked).toBe(2);
    const s = await api.statusAsync();
    expect(s).toMatchObject({ transport: "relay", relay: "wss://ossys.test/ossys-relay" });
    expect(s.message).toMatch(/site's relay/);
    // A relay the user names (with its pairing token) is theirs: the gate is not asked.
    host.display.options = [["network.token", "sesame"]];
    relay.token = "sesame";
    expect((await api.statusAsync()).relay).toBe("ws://127.0.0.1:7677/ossys-net/1");
    expect(asked).toBe(2);
    // An account without networking: Relay only has none, saying why.
    allowed = false;
    host.display.options = [["network.mode", "Relay only"]];
    const none = await api.statusAsync();
    expect(none.transport).toBe("none");
    expect(none.message).toMatch(/does not use the site's relay/);
  }, 15_000); // (It waits out the relay's one second after a failure.)

  it("carries a TCP stream: data both ways, half close, close", async () => {
    await boot();
    let serverSaw = "";
    const port = await server((c) => {
      c.on("data", (d) => { serverSaw += d.toString(); });
      c.on("end", () => { c.end(`got ${serverSaw}`); });
    });
    const s = await connected(port);
    expect((await s.localAddressAsync()).ok).toBe(true);
    expect(await s.peerAddressAsync()).toEqual({ ok: true, value: { ip: LOOP, port } });
    expect(await s.sendAsync(utf8.encode("hello"), false)).toEqual({ ok: true, value: 5 });
    expect((await s.shutdownAsync(false, true)).ok).toBe(true);
    expect(text.decode(await readAll(s))).toBe("got hello");
    // A send after the half close is a broken pipe; then it is closed.
    expect(await s.sendAsync(utf8.encode("x"), false)).toEqual({ ok: false, error: "pipe" });
    await s.dropAsync();
    await expect.poll(() => relay.received.some((f) => f.op === 0x05)).toBe(true);
    await expect.poll(() => relay.sessions[0]!.session.streams.size).toBe(0);
  });

  it("reports refused connections, and non-blocking connects through poll and take-error", async () => {
    await boot();
    const closed = await server(() => {});
    servers.pop()!.close();
    const s = await open();
    expect(await s.connectAsync({ ip: LOOP, port: closed }, false)).toEqual({ ok: false, error: "connection-refused" });
    const port = await echoServer();
    const n = await open();
    expect(await n.connectAsync({ ip: LOOP, port }, true)).toEqual({ ok: false, error: "in-progress" });
    // A second connect while the first is under way is "already"; on loopback the first may have finished by then, as on Linux (EISCONN).
    expect([{ ok: false, error: "already" }, { ok: false, error: "is-connected" }]).toContainEqual(await n.connectAsync({ ip: LOOP, port }, true));
    const ready = await n.pollAsync(NetReadiness.writable, 5000);
    expect(ready.ok && ready.value & NetReadiness.writable).toBeTruthy();
    expect(await n.takeErrorAsync()).toBeUndefined();
    expect(await n.connectAsync({ ip: LOOP, port }, true)).toEqual({ ok: false, error: "is-connected" });
    const bad = await open();
    await bad.connectAsync({ ip: LOOP, port: closed }, true);
    const r = await bad.pollAsync(NetReadiness.writable, 5000);
    expect(r.ok && r.value & NetReadiness.failed).toBeTruthy();
    expect(await bad.takeErrorAsync()).toBe("connection-refused");
    // A receive with nothing there, not waiting.
    expect(await n.receiveAsync(10, 2)).toEqual({ ok: false, error: "again" });
  });

  it("honours the receive timeout", async () => {
    await boot();
    const s = await connected(await server(() => {}));
    await s.setOptionAsync("receive-timeout", 50_000n);
    const t = Date.now();
    expect(await s.receiveAsync(10, 0)).toEqual({ ok: false, error: "again" });
    expect(Date.now() - t).toBeGreaterThanOrEqual(45);
    expect(await s.getOptionAsync("receive-timeout")).toEqual({ ok: true, value: 50_000n });
    expect((await s.setOptionAsync("no-delay", 1n)).ok).toBe(true);
  });

  it("a slow reader holds the relay back: never more than the credit in flight", async () => {
    await boot();
    const big = Buffer.alloc(3 << 20, 7);
    big.write("start");
    const s = await connected(await server((c) => c.end(big)));
    await new Promise((r) => setTimeout(r, 300));
    // Nothing read yet: the relay stopped at the credit it was given.
    expect(relay.outstanding).toBeLessThanOrEqual(WINDOW);
    expect(await s.pendingAsync()).toBeLessThanOrEqual(WINDOW);
    const got = await readAll(s);
    expect(got.length).toBe(big.length);
    expect(Buffer.from(got).equals(big)).toBe(true);
    expect(relay.outstanding).toBeLessThanOrEqual(WINDOW);
  });

  it("a slow far end holds the program back: sending stops when credit runs out", async () => {
    await boot();
    let peer!: TcpSocket;
    const s = await connected(await server((c) => { peer = c; c.pause(); }));
    const chunk = new Uint8Array(65536);
    let sent = 0;
    // Send without waiting; when there is no credit, wait a little for some. Once the far
    // end's buffers are full, credit stops coming back: the sender has been stopped.
    for (let idle = 0; idle < 8;) {
      const r = await s.sendAsync(chunk, true);
      if (r.ok) { sent += r.value; idle = 0; } else { expect(r.error).toBe("again"); idle++; await new Promise((w) => setTimeout(w, 50)); }
      if (sent > 512 << 20) throw new Error("never stopped");
    }
    expect(sent).toBeGreaterThan(WINDOW);
    // Not a byte beyond the credit reached the relay.
    expect(relay.sent.some((f) => f.op === 0x85 && f.size === 2)).toBe(false);
    // A blocking send waits, and goes once the far end reads.
    const later = s.sendAsync(chunk, false);
    let done = false;
    void later.then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(false);
    peer.resume();
    expect((await later).ok).toBe(true);
  }, 60_000);

  it("carries UDP, and receives only from a connected peer", async () => {
    await boot();
    const udp = createSocket("udp4");
    udp.on("message", (m, from) => udp.send(Buffer.concat([Buffer.from("re:"), m]), from.port, from.address));
    await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
    const port = udp.address().port;
    const s = await open("datagram");
    expect(await s.sendToAsync(utf8.encode("ping"), { ip: LOOP, port }, false)).toEqual({ ok: true, value: 4 });
    const d = await s.receiveFromAsync(100, 0);
    expect(d.ok && text.decode(d.value.data)).toBe("re:ping");
    expect(d.ok && d.value.sender).toEqual({ ip: LOOP, port });
    // Cut to fit, with the real size.
    await s.sendToAsync(utf8.encode("longer"), { ip: LOOP, port }, false);
    const cut = await s.receiveFromAsync(4, 0);
    expect(cut.ok && [text.decode(cut.value.data), cut.value.size]).toEqual(["re:l", 9]);
    udp.close();
  });

  it("resolves names through the relay, and answers DNS questions sent to its own address", async () => {
    await boot();
    expect(await api.resolveAsync("echo.test", 0)).toEqual({ ok: true, value: [LOOP] });
    expect(await api.resolveAsync("nowhere.test", 0)).toEqual({ ok: false, error: "no-name" });
    expect(await api.resolveAsync("localhost", 4)).toEqual({ ok: true, value: [LOOP] });
    expect(await api.resolveAsync("10.1.2.3", 0)).toEqual({ ok: true, value: [Uint8Array.of(10, 1, 2, 3)] });
    const two = await api.resolveAsync("two.test", 6);
    expect(two.ok && two.value.map(formatIp)).toEqual(["::1"]);
    // As musl asks: a datagram to 127.0.0.53, port 53.
    const s = await open("datagram");
    const ask = async (name: string, type: number) => {
      await s.sendToAsync(buildQuery(7, name, type), { ip: Uint8Array.of(127, 0, 0, 53), port: 53 }, false);
      const r = await s.receiveFromAsync(512, 0);
      if (!r.ok) throw new Error(r.error);
      expect(r.value.sender).toEqual({ ip: Uint8Array.of(127, 0, 0, 53), port: 53 });
      return r.value.data;
    };
    const a = await ask("echo.test", 1);
    expect(a[3]! & 15).toBe(0); // NOERROR
    expect(new DataView(a.buffer).getUint16(6)).toBe(1); // one answer
    expect([...a.subarray(a.length - 4)]).toEqual([127, 0, 0, 1]);
    // A name with no IPv6 address: "no such records", not "no such name".
    const aaaa = await ask("echo.test", 28);
    expect([aaaa[3]! & 15, new DataView(aaaa.buffer).getUint16(6)]).toEqual([0, 0]);
    const nx = await ask("nowhere.test", 1);
    expect(nx[3]! & 15).toBe(3); // NXDOMAIN
    // The relay was asked once for each name (both kinds of address at once), and not again for the DNS questions.
    expect(relay.received.filter((f) => f.op === 0x08).length).toBe(3);
  });

  it("queues lookups beyond sixteen at once", async () => {
    await boot(undefined, (r) => { r.resolveDelayMs = 20; for (let i = 0; i < 40; i++) r.names[`n${i}.test`] = [`10.0.0.${i}`]; });
    const all = await Promise.all(Array.from({ length: 40 }, (_, i) => api.resolveAsync(`n${i}.test`, 4)));
    expect(all.every((r) => r.ok)).toBe(true);
  });

  it("sends echoes, and maps ICMP sockets onto them", async () => {
    await boot();
    expect(await api.echoAsync("echo.test", 3, 56, 1000)).toEqual({ ok: true, value: { roundTripUs: 1500, ttl: 57, responder: LOOP, icmp: true, method: "icmp" } });
    const s = await open("icmp");
    const req = new Uint8Array(8 + 16);
    req[0] = 8; req[6] = 0; req[7] = 9;
    req.set(utf8.encode("payload-payload!"), 8);
    expect(await s.sendToAsync(req, { ip: LOOP, port: 0 }, false)).toEqual({ ok: true, value: 24 });
    const r = await s.receiveFromAsync(100, 0);
    if (!r.ok) throw new Error(r.error);
    expect([r.value.data[0], r.value.data[7], r.value.ttl]).toEqual([0, 9, 57]);
    const local = await s.localAddressAsync();
    expect(local.ok && (r.value.data[4]! << 8 | r.value.data[5]!)).toBe(local.ok ? local.value.port : -1);
    expect(text.decode(r.value.data.subarray(8))).toBe("payload-payload!");
    expect(relay.echoes.at(-1)).toMatchObject({ host: "127.0.0.1", sequence: 9, size: 16 });
    // A reply from another address than the one pinged is not this socket's: the program sees it as lost.
    relay.echoFrom = "10.0.0.9";
    req[7] = 10;
    expect((await s.sendToAsync(req, { ip: LOOP, port: 0 }, false)).ok).toBe(true);
    expect(await s.receiveFromAsync(100, NetReceiveFlags.dontWait)).toEqual({ ok: false, error: "again" });
    await new Promise((r) => setTimeout(r, 50));
    expect(await s.receiveFromAsync(100, NetReceiveFlags.dontWait)).toEqual({ ok: false, error: "again" });
  });

  it("fails streams when the relay goes, and connects again after a pause", async () => {
    await boot();
    const s = await connected(await echoServer());
    relay.kill();
    expect(await s.receiveAsync(10, 0)).toEqual({ ok: false, error: "connection-reset" });
    // Straight after: there is no relay, and Automatic means the browser alone.
    expect((await api.statusAsync()).transport).toBe("browser");
    await new Promise((r) => setTimeout(r, 1100));
    expect((await api.statusAsync()).transport).toBe("relay");
    const again = await connected(await echoServer());
    await again.sendAsync(utf8.encode("back"), false);
    expect(text.decode((await again.receiveAsync(10, 0) as { value: Uint8Array }).value)).toBe("back");
  });

  it("in Relay only mode, fails cleanly while the relay is down", async () => {
    await boot([["network.token", "sesame"], ["network.mode", "Relay only"]], (r) => { r.up = false; });
    const s = await open();
    expect(await s.connectAsync({ ip: LOOP, port: 80 }, false)).toEqual({ ok: false, error: "network-down" });
    expect(await api.resolveAsync("echo.test", 0)).toEqual({ ok: false, error: "name-unavailable" });
    const st = await api.statusAsync();
    expect(st).toMatchObject({ transport: "none" });
    expect(st.message).toMatch(/no relay at ws:\/\/127\.0\.0\.1:7677/);
    // Tried once, then left for a while rather than at every call.
    expect(relay.connects).toBe(1);
  });

  it("allows 256 streams at once", async () => {
    await boot();
    const port = await echoServer();
    const many = await Promise.all(Array.from({ length: 256 }, () => connected(port)));
    const one = await open();
    expect(await one.connectAsync({ ip: LOOP, port }, false)).toEqual({ ok: false, error: "too-many" });
    await many[0]!.dropAsync();
    await expect.poll(() => relay.sessions[0]!.session.streams.size).toBe(255);
    const s = await open();
    expect((await s.connectAsync({ ip: LOOP, port }, false)).ok).toBe(true);
  }, 20_000);

  it("in its worker: a receive given up loses nothing, a socket and a pipe are waited on as one, and its death revokes every socket at once", async () => {
    await boot();
    let far!: TcpSocket;
    const s = await connected(await server((c) => { far = c; }));
    const core = client.core<KernelCore>();
    const ask = (on: unknown, js: string, args: unknown[]) => client.prepare(on as Stub, js, args).call;
    const got = async () => text.decode((await s.receiveAsync(100, 0) as { value: Uint8Array }).value);
    // A receive that is given up (here the wait's time runs out; a signal for a process ends it the same way, by the
    // caller's onInterrupt carried to the worker): the module is told, the call ends there, and what comes next is not eaten by it.
    // (Each method is called once before it is prepared: that binds it, which `prepare` could only do with a blocking call.)
    await s.receiveAsync(0, 0);
    expect(await core.firstAsync([ask(s, "receive", [100, 0])], 30)).toEqual({ ok: true, value: undefined });
    far.write("kept");
    expect(await got()).toBe("kept");
    // poll and select: one wait in the kernel over a socket (a call to the worker) and a pipe (the kernel's own). The
    // pipe wins and the socket's wait is given up; then the socket wins, and its bytes are still there to read.
    const [r, w] = await (await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2")).pipeAsync();
    await Promise.all([s.pollAsync(0, 0), r.pollAsync(0, 0)]);
    const either = () => core.firstAsync([ask(s, "poll", [NetReadiness.readable, -1]), ask(r, "poll", [FsReadiness.readable, -1])], 5000);
    const first = either();
    await w.writeAsync(utf8.encode("x"));
    expect(await first).toMatchObject({ ok: true, value: { index: 1 } });
    await r.readAsync(10);
    const second = either();
    far.write("socket");
    expect(await second).toMatchObject({ ok: true, value: { index: 0 } });
    expect(await got()).toBe("socket");
    // The worker dies: a receive that was waiting is answered at once, the socket is revoked, and the module is loaded
    // again, with a connection to the relay of its own.
    const waiting = s.receiveAsync(100, 0).catch((e: Error) => e.message);
    const used = kernel!.stats().kernelTime;
    kernel!.moduleLimits.settledMs = 0;
    crash("died on purpose");
    expect(await waiting).toMatch(/revoked/);
    expect(await s.pollAsync(0, 0).catch((e: Error) => e.message)).toMatch(/revoked/);
    await expect.poll(async () => (await client.lookupAsync<NetNetwork>("ossys:net/network@0.2").then((n) => n.statusAsync()).catch(() => null))?.transport, { timeout: 5000 }).toBe("relay");
    expect(relay.connects).toBe(2);
    // (The kernel level's processor time has the worker's in it, and keeps a dead worker's.)
    expect(kernel!.stats().kernelTime).toBeGreaterThanOrEqual(used);
  });

  it("says, as the system's notification and in the log, each time the tunnel's configuration is set or cleared, and where its traffic goes", async () => {
    await boot();
    const said: { summary: string; body: string; from: string }[] = [];
    await kernel!.install({
      manifest: { title: "Desk", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:desktop/wimp@0.49.0"], imports: [] },
      init: () => ({ exports: { "ossys:desktop/wimp@0.49.0": { notify: (summary: string, body: string, _u: number, _t: number, caller: { name: string }) => { said.push({ summary, body, from: caller.name }); } } as never } }),
    });
    let tunnel!: { importConfigAsync(text: string): Promise<{ ok: boolean }>; clearAsync(): Promise<void> };
    await kernel!.install({
      manifest: { title: "Changer", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.2"] },
      init: async (ctx) => { tunnel = await ctx.lookup("ossys:tunnel/tunnel@0.2") as never; return {}; },
    });
    const k = (n: number) => Buffer.alloc(32, n).toString("base64");
    expect((await tunnel.importConfigAsync(`[Interface]\nPrivateKey = ${k(1)}\nAddress = 10.8.0.2/32\n[Peer]\nPublicKey = ${k(2)}\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0\n`)).ok).toBe(true);
    await tunnel.clearAsync();
    await tunnel.clearAsync();
    await expect.poll(() => said.length).toBe(2);
    expect(said.map((n) => [n.from, n.summary, n.body.includes("192.0.2.1:51820")])).toEqual([["Net", "The tunnel's configuration was set", true], ["Net", "The tunnel's configuration was cleared", true]]);
    expect(host.logs.join("\n")).toMatch(/tunnel: the tunnel's configuration was set\. Traffic to the tunnel's addresses now goes to 192\.0\.2\.1:51820/);
  });

  it("a lookup and a request of the browser's under way as another tunnel takes one's place end at once, and are not asked of the other (ADR 0191)", async () => {
    let started!: () => void;
    const asked: string[] = [], began = new Promise<void>((r) => { started = r; });
    // (A relay slow to answer a lookup, and a browser's fetch that never does.)
    await boot(undefined, (r) => { r.resolveDelayMs = 60_000; });
    relay.fetch = (url, init) => { asked.push(String(url)); started(); return new Promise((_r, no) => { init?.signal?.addEventListener("abort", () => no(new Error("ended"))); }); };
    let tunnel!: TunnelTunnel, tunnels!: TunnelTunnels;
    await kernel!.install({
      manifest: { title: "Keeper", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.4", "ossys:tunnel/tunnels@0.4"] },
      init: async (ctx) => { tunnel = await ctx.lookup("ossys:tunnel/tunnel@0.4") as never; tunnels = await ctx.lookup("ossys:tunnel/tunnels@0.4") as never; return {}; },
    });
    const k = (n: number) => Buffer.alloc(32, n).toString("base64");
    const text = (net: string) => `[Interface]\nPrivateKey = ${k(1)}\nAddress = 10.8.0.2/32\n[Peer]\nPublicKey = ${k(2)}\nEndpoint = 192.0.2.1:51820\nAllowedIPs = ${net}\n`;
    await tunnels.addAsync("a", text("10.0.0.0/8"));
    const other = await tunnels.addAsync("b", text("0.0.0.0/0"));
    if (!other.ok) throw new Error(other.error);
    void tunnel.setOnAsync(true).catch(() => {}); // (no service here: it waits for one, and stays on)
    await expect.poll(async () => (await tunnel.statusAsync()).state).not.toBe("off");
    const request = api.httpRequestAsync({ method: "GET", url: "http://203.0.113.5/", headers: [], body: new Uint8Array(0), timeoutMs: 0 });
    const lookup = api.resolveAsync("slow.example", 4);
    await began;
    await expect.poll(() => relay.received.filter((f) => f.op === 0x08).length).toBe(1);
    void tunnels.chooseAsync(other.value.id).catch(() => {});
    expect(await Promise.all([request, lookup])).toEqual([{ ok: false, error: "network-unreachable" }, { ok: false, error: "name-unavailable" }]);
    expect([asked, relay.received.filter((f) => f.op === 0x08).length]).toEqual([["http://203.0.113.5/"], 1]);
    await tunnel.clearAsync();
    await tunnel.clearAsync();
  });

  it("is off when it is told to be", async () => {
    await boot([["network.mode", "Off"]]);
    const s = await open();
    expect(await s.connectAsync({ ip: LOOP, port: 80 }, false)).toEqual({ ok: false, error: "network-down" });
    expect((await api.statusAsync()).transport).toBe("none");
    expect(relay.connects).toBe(0);
  });

  it("keeps a confined personality's UDP on the machine's own address apart from everyone else's (ADR 0169)", async () => {
    // Net's worker is told the personality's name with each call.
    const w = new Writer();
    writeCaller(w, 7, { id: 5, kind: "process", name: "p", program: "/bin/x", confined: { name: "linux", files: [["/home", true]] }, onInterrupt: () => () => {} });
    const r = new Reader(w.finish());
    expect([r.u32(), readCaller(r, () => () => {})]).toMatchObject([7, { id: 5, kind: "process", name: "p", program: "/bin/x", confined: { name: "linux", files: [] } }]);
    const module = await net.init({ log: () => {}, host: createTestHost({ net }) } as never, "");
    const make = (module.exports!["ossys:net/network@0.5.0"] as unknown as { createSocket(six: boolean, kind: string, caller: object): Promise<{ value: Record<string, (...a: unknown[]) => Promise<{ ok: boolean; error?: string; value: { port: number } }>> }> }).createSocket;
    const socket = async (personality?: string) => (await make(false, "datagram", personality ? { confined: { name: personality, files: [] } } : {})).value;
    const mine = await socket(), guest = await socket("linux"), other = await socket("dos"), sibling = await socket("linux");
    // Each has the same port to itself, and a datagram goes to its own.
    for (const s of [mine, guest, other]) expect(await s.bind!({ ip: LOOP, port: 45454 })).toMatchObject({ ok: true });
    expect(await sibling.bind!({ ip: LOOP, port: 45454 })).toMatchObject({ ok: false, error: "address-in-use" });
    await sibling.sendTo!(utf8.encode("hello"), { ip: LOOP, port: 45454 }, false, {});
    const heard = await Promise.all([mine, guest, other].map((s) => s.receiveFrom!(10, NetReceiveFlags.dontWait, { onInterrupt: () => () => {} })));
    expect(heard.map((h) => h.ok || h.error)).toEqual(["again", true, "again"]);
  });

  it("carries UDP to the machine's own address itself, networking off: addresses, boundaries, a connected pair, a port no one holds", async () => {
    await boot([["network.mode", "Off"]]);
    const got = async (s: NetSocket, len = 100) => { const r = await s.receiveFromAsync(len, 0); if (!r.ok) throw new Error(r.error); return r.value; };
    const portOf = async (s: NetSocket) => { const r = await s.localAddressAsync(); if (!r.ok) throw new Error(r.error); return r.value.port; };
    // As libc-test's functional/socket: bound to the any-address, port 0, then reached at 127.0.0.1.
    const a = await open("datagram"), b = await open("datagram");
    expect((await a.bindAsync({ ip: new Uint8Array(4), port: 0 })).ok).toBe(true);
    const port = await portOf(a);
    expect(port).toBeGreaterThanOrEqual(32768);
    expect(await a.receiveFromAsync(100, NetReceiveFlags.dontWait)).toEqual({ ok: false, error: "again" });
    expect(await b.sendToAsync(utf8.encode("one"), { ip: LOOP, port }, false)).toEqual({ ok: true, value: 3 });
    expect(await b.sendToAsync(utf8.encode("second"), { ip: LOOP, port }, false)).toEqual({ ok: true, value: 6 });
    const ready = await a.pollAsync(NetReadiness.readable, 0);
    expect(ready.ok && ready.value & NetReadiness.readable).toBeTruthy();
    const one = await got(a);
    expect([text.decode(one.data), one.sender]).toEqual(["one", { ip: LOOP, port: await portOf(b) }]);
    // Each datagram whole and alone: one cut short loses the rest.
    const two = await got(a, 2);
    expect([text.decode(two.data), two.size]).toEqual(["se", 6]);
    expect(await a.sendToAsync(utf8.encode("back"), one.sender, false)).toEqual({ ok: true, value: 4 });
    expect(text.decode((await got(b)).data)).toBe("back");
    // In use: the address again, or the any-address on its port.
    const c = await open("datagram");
    expect(await c.bindAsync({ ip: LOOP, port })).toEqual({ ok: false, error: "address-in-use" });
    // A connected socket hears only its peer.
    expect((await c.bindAsync({ ip: LOOP, port: 0 })).ok).toBe(true);
    expect((await c.connectAsync({ ip: LOOP, port }, false)).ok).toBe(true);
    expect(await c.sendAsync(utf8.encode("hi"), false)).toEqual({ ok: true, value: 2 });
    expect((await got(a)).sender).toEqual({ ip: LOOP, port: await portOf(c) });
    await b.sendToAsync(utf8.encode("stranger"), { ip: LOOP, port: await portOf(c) }, false);
    await a.sendToAsync(utf8.encode("peer"), { ip: LOOP, port: await portOf(c) }, false);
    expect(text.decode((await got(c)).data)).toBe("peer");
    // A port no one holds: lost; connected to it, "refused" at the next call.
    await a.dropAsync();
    expect(await b.sendToAsync(utf8.encode("nobody"), { ip: LOOP, port }, false)).toEqual({ ok: true, value: 6 });
    expect(await c.sendAsync(utf8.encode("gone?"), false)).toEqual({ ok: true, value: 5 });
    expect(await c.receiveFromAsync(100, NetReceiveFlags.dontWait)).toEqual({ ok: false, error: "connection-refused" });
    expect(await c.receiveFromAsync(100, NetReceiveFlags.dontWait)).toEqual({ ok: false, error: "again" });
    expect(relay.connects).toBe(0);
  });
});

/** A fetch that answers a few web pages. */
function fakeWeb(r: FakeRelay, log: { url: string; init?: RequestInit }[]) {
  r.up = false;
  r.fetch = async (url, init) => {
    log.push({ url, init });
    if (init?.mode === "no-cors") throw new TypeError("blocked by COEP");
    return new Response(init?.body ?? "", { status: 201, headers: { "content-type": "text/plain", "content-length": "999" } });
  };
}

/** One connection to the stand-in service: frames as programs/system/fetchd.c lists them. */
class Asked {
  readonly #end: FsDescriptor;
  #held = Buffer.alloc(0);
  constructor(end: FsDescriptor) { this.#end = end; }
  async #take(n: number): Promise<Buffer | null> {
    while (this.#held.length < n) {
      const r = await this.#end.readAsync(65536);
      if (!r.ok || r.value.length === 0) return null;
      this.#held = Buffer.concat([this.#held, r.value]);
    }
    const out = this.#held.subarray(0, n);
    this.#held = this.#held.subarray(n);
    return out;
  }
  async read(): Promise<[string, string] | null> {
    const head = await this.#take(5);
    const body = head && await this.#take(head.readUInt32LE(1));
    return head && body ? [String.fromCharCode(head[0]!), body.toString("latin1")] : null;
  }
  async write(type: string, data: string | Uint8Array = ""): Promise<void> {
    const bytes = Buffer.from(data);
    const head = Buffer.alloc(5);
    head[0] = type.charCodeAt(0);
    head.writeUInt32LE(bytes.length, 1);
    await this.#end.writeAsync(Buffer.concat([head, bytes]));
  }
  close() { return this.#end.dropAsync(); }
}

/** Stands in for fetchd on its socket: `serve` is given what each connection asks first, and the connection. */
async function service(serve: (ask: [string, string], c: Asked) => Promise<void>): Promise<void> {
  const l = await local.listenAsync("@ossys-fetchd", new Uint8Array(0), 1, 16);
  if (!l.ok) throw new Error(l.error);
  void (async () => {
    for (;;) {
      // (Until the test is over and the module is ended: the listener is revoked with it.)
      const c = await l.value.acceptAsync(true).catch(() => null);
      if (!c?.ok) return;
      const asked = new Asked(c.value.end);
      void asked.read().then((ask) => ask && serve(ask, asked)).then(() => asked.close());
    }
  })();
}

describe("Net in the browser alone", () => {
  const fetched: { url: string; init?: RequestInit }[] = [];
  const web = () => boot([["network.mode", "Browser only"]], (r) => { fetched.length = 0; fakeWeb(r, fetched); });
  const ip = Uint8Array.of(93, 184, 215, 14);

  it("hands names and streams to the service on its socket, and what it answers back as the program reads", async () => {
    await web();
    const asks: string[] = [];
    await service(async (ask, c) => {
      asks.push(ask.join(" "));
      if (ask[0] === "R") {
        if (ask[1].startsWith("nowhere.")) return c.write("E", "no-name ");
        if (ask[1].endsWith(" 4")) await c.write("D", "93.184.215.14\nnot an address\n");
        return c.write("F");
      }
      let sent = "";
      for (;;) {
        const f = await c.read();
        if (!f) return;
        if (f[0] === "F") break;
        sent += f[1];
        if (sent.startsWith("\x16")) return c.write("E", "not-supported a TLS connection needs the ossys-netd helper");
        if (sent.includes("cut me off")) return;
        if (sent.endsWith("\r\n\r\n")) break;
      }
      await c.write("D", `HTTP/1.1 200 OK\r\n\r\n${sent.length} `);
      for (let n = 1; n <= 12; n++) await c.write("D", new Uint8Array(65536).fill(n));
      await c.write("F");
    });
    expect(await api.resolveAsync("example.org", 0)).toEqual({ ok: true, value: [ip] });
    expect(await api.resolveAsync("nowhere.example", 0)).toEqual({ ok: false, error: "no-name" });
    expect(asks.sort()).toEqual(["R example.org 4", "R example.org 6", "R nowhere.example 4", "R nowhere.example 6"]);
    // A stream: the name the address was looked up by goes with it; the response waits for the program's window.
    const s = await open();
    expect((await s.connectAsync({ ip, port: 80 }, false)).ok).toBe(true);
    await s.sendAsync(utf8.encode("GET / HTTP/1.0\r\n"), false);
    await s.sendAsync(utf8.encode("\r\n"), false);
    await new Promise((r) => setTimeout(r, 100));
    expect(await s.pendingAsync()).toBeLessThanOrEqual(WINDOW);
    const all = await readAll(s);
    expect(asks.at(-1)).toBe("S example.org 80 0");
    expect(text.decode(all.subarray(0, 22))).toBe("HTTP/1.1 200 OK\r\n\r\n18 ");
    expect([all.length, all[all.length - 1]]).toEqual([22 + 12 * 65536, 12]);
    // An error from the service is the socket's, and its words are logged; a service that goes without finishing is a reset.
    const tls = await open();
    await tls.connectAsync({ ip, port: 443 }, false);
    expect((await tls.sendAsync(Uint8Array.of(0x16, 0x03, 0x01), false)).ok).toBe(true);
    expect(await tls.receiveAsync(100, 0)).toEqual({ ok: false, error: "not-supported" });
    await expect.poll(() => host.logs.join("\n")).toMatch(/a TLS connection needs the ossys-netd helper/);
    const cut = await open();
    await cut.connectAsync({ ip, port: 80 }, false);
    await cut.sendAsync(utf8.encode("cut me off"), false);
    expect(await cut.receiveAsync(100, 0)).toEqual({ ok: false, error: "connection-reset" });
  });

  it("with no service, fails at once saying which service is missing; what a page cannot do is refused without asking it", async () => {
    await web();
    expect(await api.resolveAsync("example.org", 0)).toEqual({ ok: false, error: "name-unavailable" });
    const s = await open();
    expect(await s.connectAsync({ ip, port: 80 }, false)).toEqual({ ok: false, error: "network-down" });
    await expect.poll(() => host.logs.join("\n")).toMatch(/the service Fetch \(\/bin\/fetchd\).* is not running/);
    const ssh = await open();
    expect(await ssh.connectAsync({ ip, port: 22 }, false)).toEqual({ ok: false, error: "network-unreachable" });
    await expect.poll(() => host.logs.join("\n")).toMatch(/port 22 needs the ossys-netd helper/);
    const udp = await open("datagram");
    expect(await udp.sendToAsync(utf8.encode("x"), { ip, port: 123 }, false)).toEqual({ ok: false, error: "network-unreachable" });
    expect(await api.createSocketAsync(false, "icmp")).toEqual({ ok: false, error: "not-supported" });
    expect((await api.statusAsync()).message).toMatch(/needs the ossys-netd helper/);
  });

  it("times an HTTPS round trip for echo, and says it was not ICMP", async () => {
    await web();
    const r = await api.echoAsync("93.184.215.14", 1, 56, 2000);
    expect(r.ok && { icmp: r.value.icmp, method: r.value.method, responder: r.value.responder }).toEqual({ icmp: false, method: "https", responder: ip });
    expect(fetched.at(-1)).toMatchObject({ url: "https://93.184.215.14/", init: { mode: "no-cors", method: "HEAD" } });
  });

  it("makes HTTP requests for programs, with the body read in pieces", async () => {
    await web();
    const r = await api.httpRequestAsync({ method: "POST", url: "https://example.org/echo", headers: [{ name: "content-type", value: "text/plain" }, { name: "Host", value: "x" }], body: utf8.encode("sent"), timeoutMs: 0 });
    if (!r.ok) throw new Error(r.error);
    expect([r.value.status, r.value.headers.find((h) => h.name === "content-type")?.value]).toEqual([201, "text/plain"]);
    expect(text.decode((await r.value.body.readAsync(2) as { value: Uint8Array }).value)).toBe("se");
    expect(text.decode((await r.value.body.readAsync(100) as { value: Uint8Array }).value)).toBe("nt");
    expect((await r.value.body.readAsync(100) as { value: Uint8Array }).value.length).toBe(0);
    expect(fetched.at(-1)!.init?.headers).toEqual([["content-type", "text/plain"]]);
    expect(await api.httpRequestAsync({ method: "GET", url: "ftp://x/", headers: [], body: new Uint8Array(0), timeoutMs: 0 })).toEqual({ ok: false, error: "invalid" });
  });

  it("takes a request body larger than a call in pieces, up to 16 MiB, and sends it whole", async () => {
    await web();
    const piece = (n: number, fill: number) => new Uint8Array(n).fill(fill);
    const made = await api.createUploadAsync();
    if (!made.ok) throw new Error(made.error);
    for (let i = 1; i <= 4; i++) expect(await made.value.writeAsync(piece(900_000, i))).toEqual({ ok: true, value: undefined });
    const r = await made.value.sendAsync({ method: "PUT", url: "https://example.org/echo", headers: [], body: utf8.encode("end"), timeoutMs: 0 });
    expect(r.ok && r.value.status).toBe(201);
    const sent = fetched.at(-1)!.init!.body as Uint8Array;
    expect([sent.length, sent[0], sent[899_999], sent[900_000], sent[3_599_999], text.decode(sent.subarray(3_600_000))]).toEqual([3_600_003, 1, 1, 2, 4, "end"]);
    // Once only; and no more than 16 MiB is kept.
    expect(await made.value.writeAsync(piece(1, 0))).toEqual({ ok: false, error: "invalid" });
    const big = await api.createUploadAsync();
    if (!big.ok) throw new Error(big.error);
    // (In pieces that fit a call: a whole mebibyte and the call's own words do not.)
    for (let i = 0; i < 32; i++) expect((await big.value.writeAsync(piece(1 << 19, 0))).ok).toBe(true);
    expect(await big.value.writeAsync(piece(1, 0))).toEqual({ ok: false, error: "message-size" });
  });

  it("in Automatic mode, uses the browser alone when no relay answers", async () => {
    await boot([], (r) => fakeWeb(r, []));
    const s = await api.statusAsync();
    expect(s.transport).toBe("browser");
    expect(s.message).toMatch(/^No relay at ws:\/\/127\.0\.0\.1:7677\/ossys-net\/1 \(there is no relay at/);
  });

  it("keeps what a sign-in page sent back on the channel for the caller that knows its state, once", async () => {
    await boot([], (r) => fakeWeb(r, []));
    const page = new BroadcastChannel("ossys-oauth-redirect");
    const state = "s".repeat(22), other = "o".repeat(30);
    // (No page in Node: no redirect URI. A state that cannot be a random one is refused.)
    expect(await api.redirectUriAsync()).toBe("");
    expect(await api.takeRedirectAsync("short", 0)).toEqual({ ok: false, error: "invalid" });
    expect(await api.takeRedirectAsync(state, 0)).toEqual({ ok: false, error: "again" });
    // Waited for, and kept for later.
    const waited = api.takeRedirectAsync(state, 5000);
    page.postMessage({ state, query: `code=one&state=${state}` });
    page.postMessage({ state: other, query: "code=two" });
    page.postMessage({ nonsense: true });
    expect(await waited).toEqual({ ok: true, value: `code=one&state=${state}` });
    await expect.poll(() => api.takeRedirectAsync(other, 0)).toEqual({ ok: true, value: "code=two" });
    expect(await api.takeRedirectAsync(other, 0)).toEqual({ ok: false, error: "again" });
    page.close();
  });
});

describe("programs' WebSockets", () => {
  let echo: WsServer;
  afterEach(async () => { await echo?.close(); });
  const at = (path: string) => `ws://127.0.0.1:${echo.port}${path}`;
  /** A loopback port where nothing listens (one just let go). */
  async function opened(path: string, protocols: string[] = [], headers: [string, string][] = []): Promise<NetWebsocket> {
    const net5 = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
    const r = await net5.websocketOpenAsync(at(path), protocols, headers.map(([name, value]) => ({ name, value })), 5000);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }
  /** The next whole message, its pieces joined. */
  async function message(ws: NetWebsocket, timeoutMs = 5000): Promise<{ binary: boolean; data: Buffer } | null> {
    const parts: Uint8Array[] = [];
    for (;;) {
      const r = await ws.receiveAsync(1 << 18, timeoutMs);
      if (!r.ok) throw new Error(r.error);
      if (!r.value) return null;
      parts.push(r.value.data);
      if (!r.value.more) return { binary: r.value.binary, data: Buffer.concat(parts) };
    }
  }

  it("in the browser alone: text and binary both ways, the subprotocol, close codes either way, no headers, bad text refused", async () => {
    echo = await startWsServer();
    await boot([["network.mode", "Browser only"]], (r) => { r.up = false; });
    const ws = await opened("/echo", ["superchat", "chat"]);
    expect(await ws.infoAsync()).toMatchObject({ state: "open", protocol: "superchat", carriedBy: "browser", url: at("/echo") });
    expect(await ws.sendAsync(utf8.encode("héllo"), false, false, -1)).toEqual({ ok: true, value: undefined });
    expect(await message(ws)).toEqual({ binary: false, data: Buffer.from("héllo") });
    // A message in two pieces is one message.
    await ws.sendAsync(Uint8Array.of(1, 2), true, true, -1);
    await ws.sendAsync(Uint8Array.of(3), true, false, -1);
    expect(await message(ws)).toEqual({ binary: true, data: Buffer.from([1, 2, 3]) });
    expect(await ws.sendAsync(Uint8Array.of(0xff, 0xfe), false, false, -1)).toEqual({ ok: false, error: "invalid" });
    expect(await ws.receiveAsync(100, 0)).toEqual({ ok: false, error: "again" });
    expect(await ws.pollAsync(NetReadiness.readable | NetReadiness.writable, 0)).toEqual({ ok: true, value: NetReadiness.writable });
    // Closed by the program: the server answers with the same code.
    expect(await ws.startCloseAsync(1001, "")).toEqual({ ok: false, error: "invalid" });
    expect(await ws.startCloseAsync(4001, "bye")).toEqual({ ok: true, value: undefined });
    expect(await ws.sendAsync(Uint8Array.of(1), true, false, -1)).toEqual({ ok: false, error: "pipe" });
    expect(await message(ws)).toBeNull();
    expect(await ws.infoAsync()).toMatchObject({ state: "closed", closeCode: 4001, closeReason: "bye", clean: true });
    // Closed by the server.
    const gone = await opened("/close?code=4002&reason=gone");
    expect(await message(gone)).toBeNull();
    expect(await gone.infoAsync()).toMatchObject({ state: "closed", closeCode: 4002, closeReason: "gone" });
    expect(await gone.pollAsync(NetReadiness.readable, 0)).toEqual({ ok: true, value: NetReadiness.readable | NetReadiness.writable | NetReadiness.hangUp });
    // What only the helper can do, and what is not a WebSocket at all.
    const net5 = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
    expect(await net5.websocketOpenAsync(at("/echo"), [], [{ name: "X-Token", value: "t" }], 0)).toEqual({ ok: false, error: "not-supported" });
    await expect.poll(() => host.logs.join("\n")).toMatch(/headers of its own needs the ossys-netd helper/);
    expect(await net5.websocketOpenAsync(`http://127.0.0.1:${echo.port}/`, [], [], 0)).toEqual({ ok: false, error: "invalid" });
    expect(await net5.websocketOpenAsync(at("/echo"), ["a b"], [], 0)).toEqual({ ok: false, error: "invalid" });
    // Nobody there.
    expect(await net5.websocketOpenAsync(`ws://127.0.0.1:${await freePort()}/`, [], [], 0)).toEqual({ ok: false, error: "connection-refused" });
  });

  it("never opens a program's WebSocket to this site's own host in the browser, whatever the port: its handshake would carry the site's cookies", async () => {
    echo = await startWsServer();
    await boot([["network.mode", "Browser only"]], (r) => { r.up = false; }, undefined, "site=127.0.0.1");
    const net5 = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
    // (Before: opened, as to any other host.)
    expect(await net5.websocketOpenAsync(at("/echo"), [], [], 0)).toEqual({ ok: false, error: "network-unreachable" });
    await expect.poll(() => host.logs.join("\n")).toMatch(/this site's own address \(127\.0\.0\.1:\d+\) goes only through the ossys-netd helper/);
  });

  it("in the browser alone, a reader that falls 4 MiB behind loses the connection (1008), and keeps what came before", async () => {
    echo = await startWsServer();
    await boot([["network.mode", "Browser only"]], (r) => { r.up = false; });
    const ws = await opened("/flood?n=96&size=65536");
    await expect.poll(async () => (await ws.infoAsync()).state, { timeout: 10_000 }).toBe("closed");
    expect(await ws.infoAsync()).toMatchObject({ closeCode: 1008, clean: false });
    let n = 0;
    while (await message(ws)) n++;
    expect(n).toBeGreaterThanOrEqual(64);
    expect(n).toBeLessThan(96);
  });

  it("through the relay: headers sent (Origin only if given), messages larger than a frame and a call, close codes", async () => {
    echo = await startWsServer();
    await boot([["network.token", "sesame"], ["network.mode", "Relay only"]]);
    const ws = await opened("/headers", ["chat"], [["Origin", "https://example.test"], ["X-Token", "secret"]]);
    expect(await ws.infoAsync()).toMatchObject({ state: "open", protocol: "chat", carriedBy: "relay" });
    const said = JSON.parse((await message(ws))!.data.toString()) as Record<string, string>;
    expect([said.origin, said["x-token"], said["sec-websocket-protocol"]]).toEqual(["https://example.test", "secret", "chat"]);
    expect(relay.wsOpened.at(-1)).toEqual({ url: at("/headers"), protocols: ["chat"], headers: [["Origin", "https://example.test"], ["X-Token", "secret"]] });
    // 900 KiB in one piece and 300 more: in frames of 64 KiB to the relay, back in pieces of 256 KiB at most.
    const big = Buffer.alloc(1200 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
    expect((await ws.sendAsync(big.subarray(0, 900 * 1024), true, true, -1)).ok).toBe(true);
    expect((await ws.sendAsync(big.subarray(900 * 1024), true, false, -1)).ok).toBe(true);
    const back = await message(ws);
    expect(back?.binary).toBe(true);
    expect(back?.data.equals(big)).toBe(true);
    expect(await ws.sendAsync(utf8.encode(""), false, false, -1)).toEqual({ ok: true, value: undefined });
    expect(await message(ws)).toEqual({ binary: false, data: Buffer.alloc(0) });
    expect((await ws.startCloseAsync(1000, "done")).ok).toBe(true);
    expect(await message(ws)).toBeNull();
    expect(await ws.infoAsync()).toMatchObject({ state: "closed", closeCode: 1000, closeReason: "done", clean: true });
    const gone = await opened("/close?code=4003&reason=away");
    expect(await message(gone)).toBeNull();
    expect(await gone.infoAsync()).toMatchObject({ closeCode: 4003, closeReason: "away", carriedBy: "relay" });
  });

  it("through the relay, back-pressure both ways: a slow reader holds the relay to its credit, a stuck server holds the sender", async () => {
    echo = await startWsServer();
    await boot([["network.token", "sesame"], ["network.mode", "Relay only"]]);
    const flood = await opened("/flood?n=48&size=65536");
    await new Promise((r) => setTimeout(r, 300));
    expect(relay.outstanding).toBeLessThanOrEqual(WINDOW);
    for (let n = 0; n < 48; n++) expect((await message(flood))?.data[0]).toBe(n);
    expect(relay.outstanding).toBeLessThanOrEqual(WINDOW);
    // The server takes nothing (the relay gives no credit back): sends are taken up to the credit and 1 MiB more, then wait.
    relay.wsHold = true;
    const ws = await opened("/sink");
    const chunk = new Uint8Array(65536);
    let sent = 0;
    for (;;) {
      const r = await ws.sendAsync(chunk, true, false, 0);
      if (!r.ok) { expect(r.error).toBe("again"); break; }
      sent += chunk.length;
      if (sent > 64 << 20) throw new Error("never held back");
    }
    expect(sent).toBeGreaterThanOrEqual(1 << 20);
    expect(sent).toBeLessThanOrEqual(WINDOW + (1 << 20) + chunk.length);
    expect((await ws.infoAsync()).buffered).toBeGreaterThanOrEqual(1 << 20);
    expect(await ws.pollAsync(NetReadiness.writable, 50)).toEqual({ ok: true, value: 0 });
    expect(await ws.sendAsync(chunk, true, false, 100)).toEqual({ ok: false, error: "again" });
  });

  it("the real helper (tools/ossys-netd) opens them too: headers, pieces both ways, back-pressure, close codes", async () => {
    echo = await startWsServer();
    const token = "helper-websocket-token";
    const port = await freePort();
    const helper = spawn("python3", [new URL("../../../tools/ossys-netd/ossys-netd.py", import.meta.url).pathname, "--port", String(port), "--allow-no-origin"], { env: { ...process.env, OSSYS_NETD_TOKEN: token }, stdio: "ignore" });
    try {
      // (Node's own WebSocket, to the helper and nothing else.)
      await boot([["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${port}/ossys-net/1`], ["network.token", token]], undefined,
        { webSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike, fetch: () => Promise.reject(new TypeError("no fetch")) });
      await expect.poll(async () => (await api.statusAsync()).features, { timeout: 10_000, interval: 200 }).toContain("websocket");
      const ws = await opened("/headers", ["chat"], [["Origin", "https://example.test"], ["X-Token", "secret"]]);
      expect(await ws.infoAsync()).toMatchObject({ protocol: "chat", carriedBy: "relay" });
      const said = JSON.parse((await message(ws))!.data.toString()) as Record<string, string>;
      expect([said.origin, said["x-token"]]).toEqual(["https://example.test", "secret"]);
      const big = Buffer.alloc(700 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = (i * 13) & 0xff;
      await ws.sendAsync(big.subarray(0, 300 * 1024), true, true, -1);
      await ws.sendAsync(big.subarray(300 * 1024), true, false, -1);
      expect((await message(ws))?.data.equals(big)).toBe(true);
      await ws.sendAsync(utf8.encode("text"), false, false, -1);
      expect(await message(ws)).toEqual({ binary: false, data: Buffer.from("text") });
      await ws.startCloseAsync(4005, "over");
      expect(await message(ws)).toBeNull();
      expect(await ws.infoAsync()).toMatchObject({ closeCode: 4005, closeReason: "over", clean: true });
      // A server that reads nothing: the sender is held back once the helper's socket and the credit are full.
      const sink = await opened("/sink");
      let sent = 0;
      for (let idle = 0; idle < 6;) {
        const r = await sink.sendAsync(new Uint8Array(65536), true, false, 0);
        if (r.ok) { sent += 65536; idle = 0; } else { idle++; await new Promise((w) => setTimeout(w, 50)); }
        if (sent > 256 << 20) throw new Error("never held back");
      }
      expect(await sink.sendAsync(new Uint8Array(65536), true, false, 100)).toEqual({ ok: false, error: "again" });
      const gone = await opened("/close?code=4006&reason=bye");
      expect(await message(gone)).toBeNull();
      expect(await gone.infoAsync()).toMatchObject({ closeCode: 4006, closeReason: "bye" });
      const net5 = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
      // Nobody there.
      expect(await net5.websocketOpenAsync(`ws://127.0.0.1:${await freePort()}/`, [], [], 0)).toEqual({ ok: false, error: "connection-refused" });
    } finally {
      helper.kill();
    }
  }, 60_000);

  it("in Automatic mode: the browser carries one with no headers, the relay one with headers or to a port the browser refuses, and the relay is tried once when the browser's open fails", async () => {
    echo = await startWsServer();
    // (The browser here refuses any address whose query says so.)
    await boot(undefined, undefined, (r) => {
      const p = r.port();
      return { ...p, webSocket: (url, protocols) => { if (new URL(url).search === "?browser=no") throw new Error("refused"); return p.webSocket(url, protocols); } };
    });
    const plain = await opened("/echo");
    expect(await plain.infoAsync()).toMatchObject({ state: "open", carriedBy: "browser" });
    const opens = relay.wsOpened.length;
    const withHeaders = await opened("/headers", [], [["X-Token", "secret"]]);
    expect(await withHeaders.infoAsync()).toMatchObject({ carriedBy: "relay" });
    expect(relay.wsOpened.length).toBe(opens + 1);
    // The browser's open failed: the relay, once.
    const refused = await opened("/echo?browser=no");
    expect(await refused.infoAsync()).toMatchObject({ state: "open", carriedBy: "relay" });
    await refused.sendAsync(utf8.encode("by the relay"), false, false, -1);
    expect((await message(refused))?.data.toString()).toBe("by the relay");
    await expect.poll(() => host.logs.join("\n")).toMatch(/the browser could not open a WebSocket to .*trying the relay/);
    // A port browsers refuse goes to the relay at once.
    const net5 = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
    expect((await net5.websocketOpenAsync("ws://127.0.0.1:6000/", [], [], 0)).ok).toBe(false);
    expect(relay.wsOpened.at(-1)?.url).toBe("ws://127.0.0.1:6000/");
    // With the relay down, a failure in the browser is the answer.
    relay.kill();
    relay.up = false;
    expect(await net5.websocketOpenAsync(at("/echo?browser=no"), [], [], 0)).toEqual({ ok: false, error: "connection-refused" });
  });

  it("when Net's worker dies, a WebSocket is revoked at once, and a new one opens on the module loaded again", async () => {
    echo = await startWsServer();
    await boot();
    const ws = await opened("/echo");
    const waiting = ws.receiveAsync(100, -1).catch((e: Error) => e.message);
    kernel!.moduleLimits.settledMs = 0;
    crash("died on purpose");
    expect(await waiting).toMatch(/revoked/);
    expect(await ws.sendAsync(Uint8Array.of(1), true, false, -1).catch((e: Error) => e.message)).toMatch(/revoked/);
    await expect.poll(async () => (await client.lookupAsync<NetNetwork>("ossys:net/network@0.5").then((n) => n.statusAsync()).catch(() => null))?.transport, { timeout: 5000 }).toBe("relay");
    const again = await opened("/echo");
    await again.sendAsync(utf8.encode("back"), false, false, -1);
    expect((await message(again))?.data.toString()).toBe("back");
  });
});

describe("ServedFS", () => {
  /** ServedFS loaded in its worker, and a program that serves a tree over "@<socket>" as the protocol says: its files
   * (a directory is a path ending in "/"), the questions it was asked, and its end of the connection. */
  async function served(socket: string, command: string) {
    host = createTestHost({ fileswitch, memfs, net, servedfs });
    const workers = moduleWorkers(host.logs, () => host.net);
    host.startModule = (start, onCrash) => workers(start, onCrash);
    kernel = new Kernel(host);
    for (const [name, args] of [["fileswitch", "/=memfs"], ["memfs", ""], ["net", ""]] as const) expect((await kernel.load(name, args)).ok).toBe(true);
    expect(await kernel.load("servedfs")).toMatchObject({ ok: true, value: { isolation: "worker" } });
    await kernel.install({
      manifest: { title: "Program", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:net/local@0.2"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const root = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!root.ok) throw new Error("no root");
    const files = new Map<string, string>([["a.txt", "hello from the tree\n"], ["d/", ""], ["d/run,feb", "Echo hi\n"]]);
    const asked: string[] = [];
    // It listens, and asks for its tree to be mounted.
    const listening = await (await client.lookupAsync<NetLocal>("ossys:net/local@0.2")).listenAsync(`@${socket}`, utf8.encode(`\0${socket}`), 1, 4);
    if (!listening.ok) throw new Error(listening.error);
    let said = "";
    expect(await kernel.runCommand(command, { write: async (t) => { said += t; } })).toEqual({ ok: true, value: 0 });
    const conn = await listening.value.acceptAsync(false);
    if (!conn.ok) throw new Error(conn.error);
    const end = conn.value.end;
    const message = (bytes: Uint8Array) => { const out = new Uint8Array(4 + bytes.length); new DataView(out.buffer).setUint32(0, bytes.length, true); out.set(bytes, 4); return out; };
    let buf = new Uint8Array(0);
    const next = async (): Promise<Uint8Array | null> => {
      for (;;) {
        if (buf.length >= 4) {
          const n = new DataView(buf.buffer, buf.byteOffset).getUint32(0, true);
          if (buf.length >= 4 + n) { const body = buf.slice(4, 4 + n); buf = buf.slice(4 + n); return body; }
        }
        const r = await end.readAsync(65536);
        if (!r.ok || r.value.length === 0) return null;
        buf = new Uint8Array([...buf, ...r.value]);
      }
    };
    const entry = (name: string, kind: number, size: number) => { const b = new Uint8Array(19 + name.length); const v = new DataView(b.buffer); b[0] = kind; v.setBigUint64(1, BigInt(size), true); v.setBigUint64(9, 1_700_000_000_000n, true); v.setUint16(17, name.length, true); b.set(utf8.encode(name), 19); return b; };
    const isDir = (p: string) => p === "" || files.has(`${p}/`);
    void (async () => {
      for (let q; (q = await next());) {
        const op = String.fromCharCode(q[0]!), v = new DataView(q.buffer, q.byteOffset + 1);
        const fixed = op === "R" ? 12 : op === "T" ? 8 : op === "W" ? 12 + v.getUint32(8, true) : op === "N" ? 4 + v.getUint32(0, true) : 0;
        const path = text.decode(q.subarray(op === "W" ? 13 : 1 + fixed, op === "W" ? 1 + fixed : undefined));
        asked.push(`${op} ${path}`);
        let reply: Uint8Array = Uint8Array.of(0);
        if (op === "L") {
          const inside = [...files.keys()].filter((k) => k !== `${path}/` && k.startsWith(path ? `${path}/` : "") && !k.slice(path ? path.length + 1 : 0).replace(/\/$/, "").includes("/"));
          reply = isDir(path) ? Uint8Array.of(0, ...inside.flatMap((k) => [...entry(k.slice(path ? path.length + 1 : 0).replace(/\/$/, ""), k.endsWith("/") ? 2 : 1, files.get(k)!.length)])) : Uint8Array.of(1);
        } else if (op === "S") reply = isDir(path) ? Uint8Array.of(0, ...entry("", 2, 0).subarray(0, 17)) : files.has(path) ? Uint8Array.of(0, ...entry("", 1, files.get(path)!.length).subarray(0, 17)) : Uint8Array.of(1);
        else if (op === "R") {
          const off = Number(v.getBigUint64(0, true)), len = v.getUint32(8, true);
          reply = files.has(path) ? Uint8Array.of(0, ...utf8.encode(files.get(path)!).subarray(off, off + len)) : Uint8Array.of(1);
        } else if (op === "W") files.set(path, text.decode(q.subarray(1 + fixed)));
        else if (op === "M") files.set(`${path}/`, "");
        else if (op === "D") files.delete(files.has(path) ? path : `${path}/`);
        else if (op === "N") { const from = text.decode(q.subarray(5, 1 + fixed)); asked.push(`  from ${from}`); files.set(path, files.get(from)!); files.delete(from); }
        else if (op === "T") asked.push(`  at ${v.getBigUint64(0, true)}`);
        await end.writeAsync(message(reply));
      }
    })();
    return { fs: root.value, said, asked, files, end };
  }

  it("mounts a tree a program serves over its socket at /tmp/served/<name>, reads it, and unmounts it when the program goes", async () => {
    const { fs, said, asked, end } = await served("test-tree", 'servefs @test-tree "arc/hive"');
    expect(said).toBe("/tmp/served/arc_hive\n");
    const read = async (path: string) => {
      const f = await fs.openAtAsync(path, FsOpenFlags.read, 0);
      if (!f.ok) return f.error;
      const r = await f.value.readAsync(4096);
      await f.value.dropAsync();
      return r.ok ? text.decode(r.value) : r.error;
    };
    const dir = await fs.openAtAsync("tmp/served/arc_hive", FsOpenFlags.read | FsOpenFlags.directory, 0);
    expect(dir.ok && (await dir.value.readDirAsync())).toMatchObject({ ok: true, value: [{ name: "a.txt", kind: "regular" }, { name: "d", kind: "directory" }] });
    // What a listing named is not asked again: its stat comes with it.
    expect(await fs.statAtAsync("tmp/served/arc_hive/a.txt")).toMatchObject({ ok: true, value: { kind: "regular", size: 20n, mtimeNs: 1_700_000_000_000_000_000n, mode: 0o444 } });
    expect(await read("tmp/served/arc_hive/a.txt")).toBe("hello from the tree\n");
    expect(await read("tmp/served/arc_hive/d/run,feb")).toBe("Echo hi\n");
    expect(await read("tmp/served/arc_hive/none")).toBe("noent");
    expect((await fs.openAtAsync("tmp/served/arc_hive/new", FsOpenFlags.write | FsOpenFlags.create, 0o644)).ok).toBe(false);
    expect(asked).not.toContain("S a.txt");
    // The program goes: so does its tree.
    await end.dropAsync();
    await expect.poll(async () => (await fs.statAtAsync("tmp/served/arc_hive")).ok, { timeout: 5000 }).toBe(false);
    await kernel!.kill("ServedFS");
  });

  it("with -rw, gives the program a file written whole when it is closed, and asks it to make, rename, delete and date", async () => {
    const { fs, asked, files } = await served("rw-tree", "servefs @rw-tree box -rw");
    const at = "tmp/served/box";
    expect(await fs.statAtAsync(at)).toMatchObject({ ok: true, value: { mode: 0o755 } });
    // A new file: listed while it is open, given whole once it is closed, and only then.
    const f = await fs.openAtAsync(`${at}/d/new.txt`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(utf8.encode("one, "));
    await f.value.writeAsync(utf8.encode("two"));
    expect(await fs.statAtAsync(`${at}/d/new.txt`)).toMatchObject({ ok: true, value: { kind: "regular", size: 8n } });
    expect(asked.filter((a) => a.startsWith("W"))).toEqual([]);
    await f.value.dropAsync();
    await expect.poll(() => files.get("d/new.txt"), { timeout: 5000 }).toBe("one, two");
    expect(asked.filter((a) => a.startsWith("W"))).toEqual(["W d/new.txt"]);
    // Appending to a file reads it first, and gives it back whole.
    const g = await fs.openAtAsync(`${at}/a.txt`, FsOpenFlags.write | FsOpenFlags.append, 0);
    if (!g.ok) throw new Error(g.error);
    await g.value.writeAsync(utf8.encode("more\n"));
    await g.value.dropAsync();
    await expect.poll(() => files.get("a.txt"), { timeout: 5000 }).toBe("hello from the tree\nmore\n");
    // A directory, a rename into it, a time, a delete; a directory with something in it is not removed.
    expect(await fs.createDirAtAsync(`${at}/e`, 0o755)).toEqual({ ok: true, value: undefined });
    expect(await fs.renameAtAsync(`${at}/a.txt`, `${at}/e/b.txt`)).toEqual({ ok: true, value: undefined });
    expect(await fs.setTimeAtAsync(`${at}/e/b.txt`, 1_800_000_000_000_000_000n)).toEqual({ ok: true, value: undefined });
    expect(await fs.removeDirAtAsync(`${at}/e`)).toEqual({ ok: false, error: "notempty" });
    expect(await fs.unlinkAtAsync(`${at}/e/b.txt`)).toEqual({ ok: true, value: undefined });
    expect(await fs.removeDirAtAsync(`${at}/e`)).toEqual({ ok: true, value: undefined });
    expect(asked.filter((a) => !/^[SLR] /.test(a))).toEqual(["W d/new.txt", "W a.txt", "M e", "N e/b.txt", "  from a.txt", "T e/b.txt", "  at 1800000000000", "D e/b.txt", "D e"]);
    expect([...files.keys()].sort()).toEqual(["d/", "d/new.txt", "d/run,feb"]);
    // Names stay within the tree.
    expect((await fs.renameAtAsync(`${at}/d/new.txt`, "tmp/elsewhere")).ok).toBe(false);
    await kernel!.kill("ServedFS");
  });

  it("with -at, mounts the tree at the program's path, and goes from there when the program does", async () => {
    const { fs, said, end } = await served("at-tree", 'servefs @at-tree "host:dir" -rw -at "/data/my box"');
    expect(said).toBe("/data/my box\n");
    expect(await fs.statAtAsync("data/my box/a.txt")).toMatchObject({ ok: true, value: { kind: "regular", size: 20n, mode: 0o644 } });
    expect(await fs.statAtAsync("tmp/served/host:dir")).toMatchObject({ ok: false });
    await end.dropAsync();
    await expect.poll(async () => (await fs.statAtAsync("data/my box/a.txt")).ok, { timeout: 5000 }).toBe(false);
    // Where it may not go (what is there already is looked at when asked: sshfs's test).
    expect(["/home/x", "/tmp/m", "relative", "/", "/home", "/tmp", "/bin/x", "/tmp/served/x", "/home/../etc", "/home//x"].map(atProblem)).toEqual([
      "", "", "the path must be absolute", "/ is the system's", "/home is the system's", "/tmp is the system's", "/bin is the system's",
      "/tmp/served is ServedFS's own", "a path of plain names, please", "write it as /home/x",
    ]);
    await kernel!.kill("ServedFS");
  });
});
