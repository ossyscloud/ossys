// Sockets through the whole stack in Node: programs in worker threads, the POSIX personality,
// the Net module, and a relay (the fake one written to the protocol document, or the real
// helper if it is in the tree), with real loopback servers on this machine.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import type { Client, KernelProcess, NetLocal, NetNetwork, TunnelTunnel, TunnelTunnelConfig, TunnelTunnels } from "@ossys/abi";
import { NodeRelay as FakeRelay, startWsServer } from "@ossys/modules/node";
import { ETC, helper, loopbackServers, nodeNet, startHelper } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";
import { keyPair, WgPeer } from "./wg-peer.ts";

const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!existsSync(new URL("posix/nettest.wasm", programs))) throw new Error("The test programs are not built. Run: pnpm image");

const lines = (out: string) => out.split("\n").filter((l) => l && !l.startsWith("ok ") && !l.startsWith("note "));

describe("sockets through the fake relay", () => {
  let s: Stack;
  let relay: FakeRelay;
  let servers: Awaited<ReturnType<typeof loopbackServers>>;

  beforeAll(async () => {
    relay = new FakeRelay();
    servers = await loopbackServers();
    s = await bootStack({ "bin/nettest": new URL("posix/nettest.wasm", programs), "bin/wstest": new URL("posix/wstest.wasm", programs), ...ETC }, { net: relay.port(), options: [["network.token", relay.token]] });
  }, 30_000);
  afterAll(async () => { relay.kill(); await servers.close(); });

  it("a WebSocket as a descriptor: read, write, recvmsg, poll, select and epoll beside a pipe, fork, dup, close", async () => {
    const echo = await startWsServer();
    try {
      const out = await s.run(`/bin/wstest ws://127.0.0.1:${echo.port} ${servers.closed}`, 60_000);
      if (process.env.NETTEST_SHOW) console.log(out);
      expect(lines(out)).toEqual(["wstest: all passed"]);
      expect(s.kernel.processes()).toEqual([]);
    } finally {
      await echo.close();
    }
  }, 60_000);

  it("passes the socket test", async () => {
    const out = await s.run(`/bin/nettest ${servers.tcp} ${servers.udp} ${servers.closed} echo.test nowhere.test`, 60_000);
    if (process.env.NETTEST_SHOW) console.log(out);
    expect(lines(out)).toEqual(["nettest: all passed"]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(50);
    // The ICMP part ran (the fake relay can echo).
    expect(out).toContain("ok   recvfrom the echo reply");
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("*net says what carries traffic", async () => {
    const out = await s.run("net");
    expect(out).toContain("Transport: relay");
    expect(out).toContain("Features : tcp, udp, dns, icmp, websocket");
    expect(out).not.toContain(relay.token);
  });
});

describe.skipIf(!existsSync(helper))("sockets through the real helper (tools/ossys-netd)", () => {
  let s: Stack;
  let netd: { port: number; child: ChildProcess };
  let servers: Awaited<ReturnType<typeof loopbackServers>>;
  const token = "whole-stack-test-token";

  beforeAll(async () => {
    netd = (await startHelper(token))!;
    servers = await loopbackServers();
    s = await bootStack({ "bin/nettest": new URL("posix/nettest.wasm", programs), ...ETC }, {
      net: nodeNet(),
      options: [["network.mode", "Relay only"], ["network.relay", `ws://127.0.0.1:${netd.port}/ossys-net/1`], ["network.token", token]],
    });
  }, 30_000);
  afterAll(async () => { netd?.child.kill(); await servers?.close(); });

  it("passes the socket test", async () => {
    const out = await s.run(`/bin/nettest ${servers.tcp} ${servers.udp} ${servers.closed} localhost.`, 60_000);
    expect(lines(out)).toEqual(["nettest: all passed"]);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);

  it("*net names the helper", async () => {
    const out = await s.run("net");
    expect(out).toContain("Transport: relay");
    expect(out).toMatch(/ossys-netd/);
  });
});

describe("loopback TCP between programs here, with networking off", () => {
  let s: Stack;
  beforeAll(async () => {
    s = await bootStack({ "bin/nettest": new URL("posix/nettest.wasm", programs), ...ETC }, { options: [["network.mode", "Off"]] });
  }, 30_000);

  it("listen, accept and connect on 127.0.0.1, ::1 and localhost: names, poll, select, epoll, back-pressure, half-close, fork, refusal", async () => {
    const out = await s.run("/bin/nettest loopback", 60_000);
    if (process.env.NETTEST_SHOW) console.log(out);
    expect(lines(out)).toEqual(["nettest: all passed"]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(40);
    expect(s.kernel.processes()).toEqual([]);
  }, 60_000);
});

const tunneld = new URL("../../../.cache/ports/out/bin/tunneld", import.meta.url), carrierd = new URL("../../../.cache/ports/out/bin/carrierd", import.meta.url);
describe.skipIf(!existsSync(tunneld) || !existsSync(carrierd))("a WireGuard tunnel (tunneld), to a peer of the tests' own through the fake relay", () => {
  let s: Stack;
  let relay: FakeRelay;
  let servers: Awaited<ReturnType<typeof loopbackServers>>;
  let peer: WgPeer;
  let tunnel: TunnelTunnel;
  let tunnels: TunnelTunnels;
  let procs: KernelProcess;
  let net: NetNetwork;
  let local: NetLocal;
  const own = keyPair(), psk = new Uint8Array(32).map((_, i) => i * 11 + 3);
  const tunneldPid = () => s.kernel.processes().find((p) => p.name.includes("tunneld"))?.pid;
  const carrierPid = () => s.kernel.processes().find((p) => p.name.includes("carrierd"))?.pid;
  /** TCP connections the relay was asked to make (OPEN_TCP): none for what the tunnel carries. */
  const opens = () => relay.received.filter((f) => f.op === 0x02).length;
  const get = (url: string, over: Partial<Parameters<NetNetwork["httpRequestAsync"]>[0]> = {}) => net.httpRequestAsync({ method: "GET", url, headers: [], body: new Uint8Array(0), timeoutMs: 20_000, ...over });
  /** A response as the caller has it: its head, and its body read to the end as text. */
  const answer = async (r: Awaited<ReturnType<typeof get>>) => {
    if (!r.ok) return r.error;
    const pieces: Uint8Array[] = [];
    for (;;) { const b = await r.value.body.readAsync(65536); if (!b.ok) return b.error; if (!b.value.length) break; pieces.push(b.value); }
    await r.value.body.dropAsync();
    return { status: r.value.status, url: r.value.url, headers: Object.fromEntries(r.value.headers.map((h) => [h.name, h.value])), body: Buffer.concat(pieces).toString() };
  };
  const v4 = (t: string) => Uint8Array.from(t.split(".").map(Number));
  /** fd00:9::<last>: the tunnel's IPv6 network (the peer at ::1, OSSys at ::2). */
  const v6 = (last: number) => Uint8Array.of(0xfd, 0, 0, 9, ...new Uint8Array(11), last);
  let config: TunnelTunnelConfig;
  const resolves = () => relay.received.filter((f) => f.op === 0x08).length;
  /**
   * How many lines of the log have `text`. Net is a module in a worker of its own: a call's answer comes back by the
   * call ring and what it logged by a message, so a line may arrive after the answer it goes with (on a busy machine
   * it does). A line that is expected is waited for (`expect.poll`), never looked for once.
   */
  const logged = (text: string | RegExp) => s.host.logs.filter((l) => (typeof text === "string" ? l.includes(text) : text.test(l))).length;

  beforeAll(async () => {
    relay = new FakeRelay();
    servers = await loopbackServers();
    peer = new WgPeer(own.publicKey, "10.9.0.1", psk, v6(1));
    peer.names.set("inside.test", "10.9.0.1");
    peer.names6.set("inside.test", v6(1));
    await peer.start();
    config = {
      privateKey: own.privateKey, addresses: [{ ip: v4("10.9.0.2"), bits: 32 }, { ip: v6(2), bits: 64 }], dns: [v4("10.9.0.1")], mtu: 1420, publicKey: peer.keys.publicKey,
      presharedKey: psk, endpoint: `127.0.0.1:${peer.port}`, allowedIps: [{ ip: v4("10.9.0.0"), bits: 24 }, { ip: v6(0), bits: 64 }], keepalive: 1,
    };
    s = await bootStack({ "bin/tunneltest": new URL("posix/tunneltest.wasm", programs), "bin/tunneld": tunneld, "sys/services/tunnel.json": new URL("../../image/root/sys/services/tunnel.json", import.meta.url),
      "bin/carrierd": carrierd, "sys/services/carrier.json": new URL("../../image/root/sys/services/carrier.json", import.meta.url), ...ETC },
      { net: relay.port(), options: [["network.token", relay.token]] });
    expect((await s.kernel.load("services")).ok).toBe(true);
    let client!: Client;
    await s.kernel.install({ manifest: { title: "TunnelTest", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.3", "ossys:tunnel/tunnels@0.4", "ossys:kernel/process@0.2", "ossys:net/network@0.5", "ossys:net/local@0.5"] }, init: (ctx) => { client = ctx.client; return {}; } });
    tunnel = await client.lookupAsync<TunnelTunnel>("ossys:tunnel/tunnel@0.3");
    tunnels = await client.lookupAsync<TunnelTunnels>("ossys:tunnel/tunnels@0.4");
    procs = await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    net = await client.lookupAsync<NetNetwork>("ossys:net/network@0.5");
    local = await client.lookupAsync<NetLocal>("ossys:net/local@0.5");
  }, 30_000);
  afterAll(async () => { relay?.kill(); peer?.close(); await servers?.close(); });

  it("costs nothing until a tunnel is set, and starts nothing until a tunnelled address is used", async () => {
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
    expect(await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 1000`, 30_000)).toMatch(/^echo ok 1000 /);
    expect(await tunnel.setConfigAsync({ ...config, privateKey: new Uint8Array(31) })).toEqual({ ok: false, error: "the private key must be 32 bytes" });
    expect(await tunnel.setConfigAsync(config)).toEqual({ ok: true, value: undefined });
    expect(await tunnel.statusAsync()).toMatchObject({ state: "idle", allowedIps: ["10.9.0.0/24", "fd00:9::/64"], dns: ["10.9.0.1"] });
    expect(await tunnel.publicKeyAsync()).toBe(Buffer.from(own.publicKey).toString("base64"));
    expect(tunneldPid()).toBe(undefined);
    expect(await s.run("services Tunnel")).toMatch(/^Tunnel +0\.4\.0 +declared/m);
  }, 60_000);

  it("the service ends after a configuration it refuses (here a peer key whose shared secret is all zeros), not left half set up", async () => {
    // (As Net would send it, past Net's own checks: straight to the service's socket, which only modules reach.)
    const c = await local.connectAsync("@ossys-tunnel", new Uint8Array(0), 1, false);
    if (!c.ok) throw new Error(c.error);
    const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");
    const body = Buffer.from(`private ${b64(own.privateKey)}\npublic ${b64(new Uint8Array(32))}\naddress 10.9.0.2/32\nallowed 10.9.0.0/24\nendpoint 127.0.0.1:${peer.port}\n`);
    const frame = Buffer.concat([Buffer.from([0x43, body.length & 0xff, body.length >> 8, 0, 0]), body]);
    await c.value.end.writeAsync(frame);
    let got = Buffer.alloc(0);
    for (let r; (r = await c.value.end.readAsync(4096)).ok && r.value.length;) got = Buffer.concat([got, r.value]);
    expect(String.fromCharCode(got[0]!) + got.subarray(5).toString()).toMatch(/^Einvalid the peer's public key is not 32 bytes of base64, or its shared secret with the private key is all zeros/);
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
    await c.value.end.dropAsync();
  }, 30_000);

  it("pings, carries TCP both ways and UDP, and looks names up, through the tunnel; elsewhere goes by the relay untouched", async () => {
    expect(await s.run("/bin/tunneltest ping 10.9.0.1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect([peer.seen.handshakes, peer.seen.echoes]).toEqual([1, 1]);
    expect(tunneldPid()).toBeTruthy();
    const through = await s.run("/bin/tunneltest echo 10.9.0.1 7 4000000", 60_000);
    expect(through).toMatch(/^echo ok 4000000 /);
    expect(peer.seen.connections).toBe(1);
    const outside = await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 4000000`, 60_000);
    expect(outside).toMatch(/^echo ok 4000000 /);
    if (process.env.TUNNEL_SHOW) console.log(`through the tunnel: ${through.trim()}; by the relay alone: ${outside.trim()}`);
    expect(await s.run("/bin/tunneltest udp 10.9.0.1 7", 30_000)).toMatch(/^udp echo ok \d+ us from 10\.9\.0\.1:7\n/);
    expect(peer.seen.datagrams).toBe(1);
    // Names, while DNS is set: all through the tunnel (echo.test, which the relay knows, is not the peer's), never the relay's.
    const asked = resolves();
    expect(await s.run("/bin/tunneltest name inside.test", 30_000)).toBe("name 10.9.0.1\n");
    expect(await s.run("/bin/tunneltest name echo.test", 30_000)).toMatch(/^name: /);
    expect(await s.run("/bin/tunneltest name localhost")).toBe("name 127.0.0.1\n");
    expect([resolves() - asked, peer.seen.questions]).toEqual([0, ["inside.test", "inside.test AAAA", "echo.test"]]);
    // Nothing for 127.0.0.1 went into the tunnel; a port nothing listens on is refused from inside it.
    expect([...peer.seen.destinations]).toEqual(["10.9.0.1"]);
    // IPv6, an IPv6 range covering it: ping6, TCP, UDP and an AAAA answer, all through the tunnel.
    expect(await s.run("/bin/tunneltest ping fd00:9::1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect(await s.run("/bin/tunneltest echo fd00:9::1 7 400000", 60_000)).toMatch(/^echo ok 400000 /);
    expect(await s.run("/bin/tunneltest udp fd00:9::1 7", 30_000)).toMatch(/^udp echo ok \d+ us from \[fd00:9::1\]:7\n/);
    expect(await s.run("/bin/tunneltest name6 inside.test", 30_000)).toBe("name6 fd00:9::1\n");
    expect([...peer.seen.destinations6]).toEqual(["fd000009000000000000000000000001"]);
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 9 10", 30_000)).toMatch(/^echo: connect: Connection refused/);
  }, 120_000);

  it("keeps the tunnel alive (PersistentKeepalive), says how it stands, and starts the service again when it is lost", async () => {
    const before = peer.seen.keepalives;
    await new Promise((r) => setTimeout(r, 2600));
    expect(peer.seen.keepalives - before).toBeGreaterThanOrEqual(2);
    const st = await tunnel.statusAsync();
    expect(st).toMatchObject({ state: "up", endpoint: `127.0.0.1:${peer.port}`, message: "" });
    expect(st.handshakeAgeMs).toBeGreaterThanOrEqual(0n);
    expect(st.sent > 4_000_000n && st.received > 4_000_000n).toBe(true);
    // The service killed: the next use starts it again, with a new handshake.
    expect((await procs.killAsync(tunneldPid()!, 9)).ok).toBe(true);
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
    expect(await s.run("/bin/tunneltest udp 10.9.0.1 7", 30_000)).toMatch(/^udp echo ok /);
    expect(peer.seen.handshakes).toBe(2);
    // Off: the service ends, and AllowedIPs go as without a tunnel (here: nowhere, through the relay), names by the relay.
    expect(await tunnel.setOnAsync(false)).toEqual({ ok: true, value: undefined });
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
    expect(await s.run("/bin/tunneltest name echo.test", 30_000)).toBe("name 127.0.0.1\n");
  }, 60_000);

  it("goes on through the relay lost and back (the same service, a handshake at once), and through a peer that restarts", async () => {
    expect(await tunnel.setOnAsync(true)).toEqual({ ok: true, value: undefined });
    const pid = tunneldPid(), shakes = peer.seen.handshakes, connects = relay.connects;
    const run = s.run("/bin/tunneltest echo 10.9.0.1 7 4000000", 60_000);
    setTimeout(() => relay.kill(), 150);
    expect(await run).toMatch(/^echo ok 4000000 /);
    expect([relay.connects > connects, tunneldPid()]).toEqual([true, pid]);
    await expect.poll(() => peer.seen.handshakes, { timeout: 5000 }).toBe(shakes + 1);
    // (IPv6 likewise: the relay lost during an echo over IPv6, which goes on.)
    const run6 = s.run("/bin/tunneltest echo fd00:9::1 7 2000000", 60_000);
    setTimeout(() => relay.kill(), 150);
    expect(await run6).toMatch(/^echo ok 2000000 /);
    await expect.poll(() => peer.seen.handshakes, { timeout: 5000 }).toBe(shakes + 2);
    // Restarted, the peer drops what comes in the session it forgot: 15 s of data unanswered make a new handshake.
    peer.forget();
    const forgot = Date.now();
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 1000", 60_000)).toMatch(/^echo ok 1000 /);
    if (process.env.TUNNEL_SHOW) console.log(`through a peer that restarted: ${Date.now() - forgot} ms`);
    expect(peer.seen.handshakes).toBe(shakes + 3);
    expect(await s.run("/bin/tunneltest echo fd00:9::1 7 1000", 60_000)).toMatch(/^echo ok 1000 /);
  }, 120_000);

  it("keeps to the MTU, fragments a large datagram both ways, and 2,000 connections leave nothing behind in tunneld", async () => {
    expect(await tunnel.setConfigAsync({ ...config, mtu: 1280 })).toEqual({ ok: true, value: undefined });
    peer.seen.largest = 0;
    expect(await s.run("/bin/tunneltest udp 10.9.0.1 7 30000", 30_000)).toMatch(/^udp echo ok /);
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 200000", 30_000)).toMatch(/^echo ok 200000 /);
    expect(peer.seen.largest).toBe(1280);
    const service = async (): Promise<[number, number, number]> => { const m = /tunneld: (\d+) connections, (\d+) TCP, (\d+) KiB/.exec(await s.run("net"))!; return [Number(m[1]), Number(m[2]), Number(m[3])]; };
    expect(await s.run("/bin/tunneltest many 10.9.0.1 7 1000 100", 120_000)).toMatch(/^many ok 1000 /);
    const [, , first] = await service();
    expect(await s.run("/bin/tunneltest many 10.9.0.1 7 1000 100", 120_000)).toMatch(/^many ok 1000 /);
    await expect.poll(async () => (await service())[0]).toBe(0);
    const [connections, tcp, memory] = await service();
    if (process.env.TUNNEL_SHOW) console.log(`tunneld after 1,000 and 2,000 connections: ${first} KiB, ${memory} KiB, ${tcp} TCP`);
    expect([connections, tcp <= 2010, memory <= first + 1024]).toEqual([0, true, true]);
  }, 300_000);

  it("refuses, never leaks, while it is on and not working: at once once it is known, saying why, until a handshake in the background", async () => {
    peer.silent = true;
    onTestFinished(() => { peer.silent = false; });
    expect(await tunnel.setConfigAsync(config)).toEqual({ ok: true, value: undefined });
    const asked = resolves(), questions = peer.seen.questions.length;
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 10", 40_000)).toMatch(/^echo: connect: (Connection timed out|Operation timed out)/);
    expect(await tunnel.statusAsync()).toMatchObject({ state: "failed", message: expect.stringMatching(/^no handshake with the tunnel's peer/) });
    const t0 = Date.now();
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 10", 30_000)).toMatch(/^echo: connect: Network unreachable/);
    const t1 = Date.now();
    expect(await s.run("/bin/tunneltest name echo.test", 30_000)).toMatch(/^name: /);
    if (process.env.TUNNEL_SHOW) console.log(`refused at once: a connection ${t1 - t0} ms, a name ${Date.now() - t1} ms`);
    expect(t1 - t0).toBeLessThan(3000);
    expect(await s.run("/bin/tunneltest echo fd00:9::1 7 10", 30_000)).toMatch(/^echo: connect: Network unreachable/);
    expect(peer.seen.destinations6.size).toBe(1);
    expect([resolves() - asked, peer.seen.questions.length - questions]).toEqual([0, 0]);
    await expect.poll(() => logged(/10\.9\.0\.1 is in the tunnel's AllowedIPs, and the tunnel is not working/)).toBeGreaterThan(0);
    // A program's HTTP request there is refused at once too, before the service that would make it is asked.
    expect([await get("http://10.9.0.1/"), carrierPid(), peer.seen.requests.length]).toEqual([{ ok: false, error: "network-unreachable" }, undefined, 0]);
    peer.silent = false;
    await expect.poll(() => s.run("/bin/tunneltest echo 10.9.0.1 7 10", 30_000), { timeout: 15_000, interval: 500 }).toMatch(/^echo ok 10 /);
  }, 120_000);

  it("with AllowedIPs 0.0.0.0/0 carries everything but the machine's own addresses", async () => {
    peer.exit = true;
    // (Counted from here, so that the test may be run again: the log and the peer's record are the whole file's.)
    const REFUSED6 = "IPv6 destinations are refused while the tunnel is on", refused6 = logged(REFUSED6), requests = peer.seen.requests.length;
    expect(await tunnel.setConfigAsync({ ...config, dns: [], allowedIps: [{ ip: v4("0.0.0.0"), bits: 0 }, { ip: new Uint8Array(16), bits: 0 }] })).toEqual({ ok: true, value: undefined });
    expect(await s.run("/bin/tunneltest echo 192.0.2.10 7 100000", 30_000)).toMatch(/^echo ok 100000 /);
    expect(await s.run("/bin/tunneltest udp 198.51.100.7 7", 30_000)).toMatch(/^udp echo ok \d+ us from 198\.51\.100\.7:7\n/);
    expect(await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 1000`, 30_000)).toMatch(/^echo ok 1000 /);
    expect(await s.run("/bin/tunneltest udp 2001:db8::7 7", 30_000)).toMatch(/^udp echo ok \d+ us from \[2001:db8::7\]:7\n/);
    expect([...peer.seen.destinations].sort()).toEqual(["10.9.0.1", "192.0.2.10", "198.51.100.7"]);
    // Without an IPv6 range, IPv6 is refused (said once), never sent outside; a program's HTTP request there too.
    expect(await tunnel.setConfigAsync({ ...config, dns: [], allowedIps: [{ ip: v4("0.0.0.0"), bits: 0 }] })).toEqual({ ok: true, value: undefined });
    const udp6 = await net.createSocketAsync(true, "datagram");
    if (!udp6.ok) throw new Error(udp6.error);
    const to6 = { ip: Uint8Array.of(0x20, 1, 0xd, 0xb8, ...new Uint8Array(11), 1), port: 7 };
    for (let i = 0; i < 2; i++) expect(await udp6.value.sendToAsync(Uint8Array.of(1), to6, false)).toEqual({ ok: false, error: "network-unreachable" });
    await expect.poll(() => logged(REFUSED6) - refused6).toBe(1);
    const tcp = opens();
    expect(await get("http://[2001:db8::1]/")).toEqual({ ok: false, error: "network-unreachable" });
    await expect.poll(() => logged("a program's HTTP request to [2001:db8::1], made through the tunnel, failed: ")).toBeGreaterThan(0);
    // Programs' HTTP requests go through the tunnel, made by the service Carrier (ADR 0143): the peer answers them, and
    // the relay is asked for no TCP connection. What a browser's fetch hid is seen (Set-Cookie), gzip is decoded, and no
    // cookie, Origin or Referer is sent.
    const started = performance.now();
    expect(await answer(await get("http://192.0.2.10/first", { headers: [{ name: "X-Mine", value: "1" }, { name: "Accept-Encoding", value: "br" }] }))).toEqual({ status: 200, url: "http://192.0.2.10/first",
      headers: { "content-type": "text/plain", "content-length": expect.any(String), "set-cookie": "seen=1", "x-peer": "wg" },
      body: expect.stringMatching(/^hello from 192\.0\.2\.10\/first \(curl\/8\.[\d.]+; deflate, gzip; accept,accept-encoding,host,user-agent,x-mine\)\n$/) });
    expect(carrierPid()).toBeTruthy();
    if (process.env.TUNNEL_SHOW) { const t0 = performance.now(); await answer(await get("http://192.0.2.10/first")); console.log(`a carried request: the first, with the service's start, ${(t0 - started).toFixed(0)} ms; the next, on the kept connection, ${(performance.now() - t0).toFixed(1)} ms`); }
    expect(await answer(await get("http://192.0.2.10/gzip"))).toMatchObject({ status: 200, headers: { "content-encoding": "gzip" }, body: "squeezed ".repeat(1000) });
    expect(await answer(await get("http://192.0.2.10/big"))).toMatchObject({ body: "b".repeat(300_000) });
    expect(await answer(await get("http://192.0.2.10/head", { method: "HEAD" }))).toMatchObject({ status: 200, body: "" });
    // The connection to a server is kept for the requests that follow: four requests, one connection.
    expect(new Set(peer.seen.requests.slice(requests).map((r) => r.split(" ")[0])).size).toBe(1);
    // An upload (create-upload, written in pieces) is sent whole, with no Content-Type of the service's own.
    const up = await net.createUploadAsync();
    if (!up.ok) throw new Error(up.error);
    const sent = Buffer.alloc(300_000, "upload ");
    expect((await up.value.writeAsync(sent.subarray(0, 200_000))).ok).toBe(true);
    expect(await answer(await up.value.sendAsync({ method: "POST", url: "http://192.0.2.10/echo", headers: [], body: sent.subarray(200_000), timeoutMs: 20_000 }))).toMatchObject({ status: 200, headers: { "x-method": "POST", "x-type": "none" }, body: sent.toString() });
    // A redirect is followed by the service, each hop routed: to another address the tunnel carries it arrives (the
    // final URL is the caller's to see); to one the tunnel cannot carry it is refused, never sent outside.
    expect(await answer(await get("http://192.0.2.10/redirect?to=http://198.51.100.7/there"))).toMatchObject({ status: 200, url: "http://198.51.100.7/there", body: expect.stringMatching(/^hello from 198\.51\.100\.7\/there /) });
    const before = peer.seen.requests.length;
    expect(await get("http://192.0.2.10/redirect?to=http://[2001:db8::2]/away")).toEqual({ ok: false, error: "network-unreachable" });
    expect(peer.seen.requests.slice(before).map((r) => r.split(" ")[2])).toEqual(["/redirect?to=http://[2001:db8::2]/away"]);
    // Told not to (the frame N, for the model's requests: ADR 0170), the service gives the redirect as the answer.
    const c = await local.connectAsync("@ossys-tunnel-http", new Uint8Array(0), 1, false);
    if (!c.ok) throw new Error(c.error);
    const frame = (type: string, body: string) => { const b = Buffer.from(body), h = Buffer.alloc(5); h.write(type); h.writeUInt32LE(b.length, 1); return Buffer.concat([h, b]); };
    const asked = peer.seen.requests.length;
    await c.value.end.writeAsync(Buffer.concat([frame("N", ""), frame("Q", "GET\nhttp://192.0.2.10/redirect?to=http://198.51.100.7/there\n"), frame("F", "")]));
    let told = Buffer.alloc(0);
    for (let r; told.length < 9 && (r = await c.value.end.readAsync(4096)).ok && r.value.length;) told = Buffer.concat([told, r.value]);
    expect([told.toString("latin1", 0, 1), told.toString("latin1", 5, 8), peer.seen.requests.length - asked]).toEqual(["H", "302", 1]);
    await c.value.end.dropAsync();
    expect(logged(REFUSED6) - refused6).toBe(1);
    // A server that never answers: the caller's timeout gives the request up.
    expect(await get("http://192.0.2.10/never", { timeoutMs: 500 })).toEqual({ ok: false, error: "timed-out" });
    expect(await answer(await get("http://192.0.2.10/after"))).toMatchObject({ status: 200 });
    expect(opens() - tcp).toBe(0);
    await tunnel.clearAsync();
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
  }, 90_000);

  it("a session takes connections in on one port alone, once asked, and only for a program that listens on every address", async () => {
    peer.exit = true;
    const key = await tunnel.sessionKeyAsync();
    if (!key.ok) throw new Error(key.error);
    peer.register(Buffer.from(key.value, "base64"));
    onTestFinished(() => { peer.register(own.publicKey); });
    expect(await tunnel.setSessionAsync({ ...config, privateKey: new Uint8Array(0), addresses: [{ ip: v4("10.9.0.2"), bits: 32 }], allowedIps: [{ ip: v4("0.0.0.0"), bits: 0 }] })).toEqual({ ok: true, value: undefined });
    await expect.poll(async () => (await tunnel.statusAsync()).state).toBe("up");
    let port = 40000;
    const dial = (to = 45678, from = "203.0.113.9") => peer.dial(from, port++, "10.9.0.2", to);
    const serve = (ip: string, count: number) => s.run(`/bin/tunneltest serve ${ip} 45678 ${count}`, 60_000);
    const told = async (d: ReturnType<typeof dial>, state: string) => { await expect.poll(() => d.state, { timeout: 8000 }).toBe(state); };
    // As shipped: a program listens, and nothing comes in.
    const first = serve("0.0.0.0", 2);
    await new Promise((r) => setTimeout(r, 500));
    await told(dial(), "refused");
    // Opened: that port alone, the program told who connects, bytes both ways and each end by itself.
    expect(await tunnel.setForwardAsync(45678)).toEqual({ ok: true, value: undefined });
    await told(dial(45679), "refused");
    // (One that says it comes from this machine itself never reaches a program.)
    const liar = dial(45678, "127.0.0.1");
    const a = dial();
    a.write("hello in there");
    await told(a, "open");
    await expect.poll(() => a.text).toBe("hello in there");
    const big = "x".repeat(300_000);
    a.write(big);
    a.end();
    await expect.poll(() => a.text.length, { timeout: 20_000 }).toBe(14 + big.length + 3);
    await told(a, "closed");
    expect(a.text.endsWith("xbye")).toBe(true);
    expect(liar.text).toBe("");
    // Closed again: those open are ended, and nothing more comes in.
    const b = dial();
    b.write("still here");
    await expect.poll(() => b.text).toBe("still here");
    expect(await tunnel.sessionAsync()).toMatchObject({ active: true, forward: 45678, taken: 2 });
    expect(await tunnel.setForwardAsync(0)).toEqual({ ok: true, value: undefined });
    await told(b, "closed");
    await told(dial(), "refused");
    expect(await first).toMatch(/^listening\nfrom 203\.0\.113\.9:\d+ to 10\.9\.0\.2:45678\nfrom 203\.0\.113\.9:\d+ to 10\.9\.0\.2:45678\n/);
    // Open with no program there, or one on 127.0.0.1 alone: refused.
    expect((await tunnel.setForwardAsync(45678)).ok).toBe(true);
    const own1 = dial();
    await expect.poll(() => own1.state === "refused" || own1.state === "closed", { timeout: 8000 }).toBe(true);
    const second = serve("127.0.0.1", 1);
    await new Promise((r) => setTimeout(r, 500));
    const c = dial();
    await expect.poll(() => c.state === "refused" || c.state === "closed", { timeout: 8000 }).toBe(true);
    expect((await tunnel.sessionAsync()).taken).toBe(0);
    await procs.killAsync(s.kernel.processes().find((p) => p.name.includes("tunneltest"))!.pid, 9);
    expect(await second).not.toContain("from");
    await tunnel.clearAsync();
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
  }, 120_000);

  it("going from one tunnel to another, on: what was open through the old one ends, and so does what was open outside to where the new one goes; nothing moves (ADR 0191)", async (ctx) => {
    // An address of this machine's that is not loopback: outside the first tunnel, inside the second.
    const here = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (!here) return ctx.skip("this machine has no address but loopback");
    const open = new Set<unknown>();
    const outside = createServer((_q, r) => { r.end("outside\n"); }).on("connection", (c) => { open.add(c); c.on("close", () => open.delete(c)); }).listen(0, here);
    await new Promise((r) => outside.once("listening", r));
    const at = (outside.address() as { port: number }).port;
    const second = new WgPeer(own.publicKey, "10.9.0.1");
    second.exit = true;
    await second.start();
    onTestFinished(async () => { while ((await tunnels.keptAsync()).length) await tunnel.clearAsync(); second.close(); outside.closeAllConnections(); outside.close(); });
    peer.exit = false;
    const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");
    const conf = (to: WgPeer, allowed: string, more = "") => `[Interface]\nPrivateKey = ${b64(own.privateKey)}\nAddress = 10.9.0.2/32\n${more}[Peer]\nPublicKey = ${b64(to.keys.publicKey)}\n${to === peer ? `PresharedKey = ${b64(psk)}\n` : ""}Endpoint = 127.0.0.1:${to.port}\nAllowedIPs = ${allowed}\n`;
    const one = await tunnels.addAsync("Office", conf(peer, "10.9.0.0/24", "DNS = 10.9.0.1\n")), two = await tunnels.addAsync("Away", conf(second, "0.0.0.0/0"));
    if (!one.ok || !two.ok) throw new Error(JSON.stringify([one, two]));
    expect(await tunnel.setOnAsync(true)).toEqual({ ok: true, value: undefined });
    const stream = async (ip: string, port: number) => {
      const r = await net.createSocketAsync(false, "stream");
      if (!r.ok) throw new Error(r.error);
      return { s: r.value, connected: await r.value.connectAsync({ ip: v4(ip), port }, false) };
    };
    const through = await stream("10.9.0.1", 7), by = await stream(here, at), udp = await net.createSocketAsync(false, "datagram");
    if (!udp.ok) throw new Error(udp.error);
    expect([through.connected.ok, by.connected.ok, (await udp.value.sendToAsync(Buffer.from("one"), { ip: v4("10.9.0.1"), port: 7 }, false)).ok]).toEqual([true, true, true]);
    expect(await udp.value.receiveFromAsync(100, 0)).toMatchObject({ ok: true });
    // (Carrier follows a redirect out of the tunnel by the relay, and keeps that connection for its next request.)
    expect(await answer(await get(`http://10.9.0.1/redirect?to=http://${here}:${at}/`))).toMatchObject({ body: "outside\n" });
    expect(open.size).toBe(2);
    const waiting = through.s.receiveAsync(10, 0), waitingBy = by.s.receiveAsync(10, 0), waitingUdp = udp.value.receiveFromAsync(10, 0);
    const seen = { ...peer.seen }, asked = opens();
    expect(await tunnels.chooseAsync(two.value.id)).toEqual({ ok: true, value: undefined });
    expect(await Promise.all([waiting, waitingBy, waitingUdp])).toEqual(["connection-reset", "connection-reset", "network-down"].map((error) => ({ ok: false, error })));
    expect(await udp.value.sendToAsync(Buffer.from("two"), { ip: v4("10.9.0.1"), port: 7 }, false)).toEqual({ ok: false, error: "network-down" });
    await expect.poll(() => open.size).toBe(0);
    // From then on all of it goes through the second, and nothing reaches the first or goes by the relay.
    await expect.poll(async () => (await tunnel.statusAsync()).state).toBe("up");
    expect((await stream(here, 7)).connected.ok).toBe(true);
    expect((await stream("10.9.0.1", 7)).connected.ok).toBe(true);
    expect(await answer(await get("http://192.0.2.10/next"))).toMatchObject({ status: 200 });
    expect([second.seen.connections, peer.seen.connections - seen.connections, peer.seen.handshakes - seen.handshakes, opens() - asked]).toEqual([3, 0, 0, 0]);
    expect((await tunnels.keptAsync()).map((t) => [t.name, t.chosen])).toEqual([["Office", false], ["Away", true]]);
    // Forgotten while on: the other is in use, off, and its service gone.
    expect((await tunnels.removeAsync(two.value.id)).ok).toBe(true);
    expect(await tunnel.statusAsync()).toMatchObject({ state: "off", endpoint: `127.0.0.1:${peer.port}` });
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
    await tunnel.clearAsync();
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
  }, 90_000);

  it("a request outside a split tunnel that is redirected into it is made again by the service, and arrives through the tunnel", async () => {
    // (The browser, told to follow no redirect while a tunnel is on, answers with one it will not show: here a stand-in
    // for its fetch says so, and a server on this machine, outside AllowedIPs, redirects to the peer's address inside.)
    const outside = createServer((q, r) => { r.writeHead(302, { Location: `http://10.9.0.1${q.url}` }).end(); });
    await new Promise<void>((r) => outside.listen(0, "127.0.0.1", r));
    const fetched: string[] = [], was = relay.fetch;
    relay.fetch = (url, init) => { fetched.push(`${init?.redirect} ${url}`); return Promise.resolve({ type: "opaqueredirect", status: 0, statusText: "", url: "", headers: new Headers(), body: null } as Response); };
    onTestFinished(() => { relay.fetch = was; outside.close(); });
    peer.exit = false;
    expect(await tunnel.setConfigAsync(config)).toEqual({ ok: true, value: undefined });
    const url = `http://127.0.0.1:${(outside.address() as { port: number }).port}/moved`;
    expect(await answer(await get(url))).toMatchObject({ status: 200, url: "http://10.9.0.1/moved", body: expect.stringMatching(/^hello from 10\.9\.0\.1\/moved /) });
    expect(fetched).toEqual([`manual ${url}`]);
    // (Anything but a GET or HEAD, which may not be made twice, is refused as before.)
    expect(await get(url, { method: "POST" })).toEqual({ ok: false, error: "network-unreachable" });
    await tunnel.clearAsync();
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
  }, 60_000);

  it("reaches its endpoint by IPv6: a literal [::1]:port, and a name with no IPv4 address; a name with both is reached by IPv4", async (ctx) => {
    const peer6 = new WgPeer(own.publicKey, "10.9.0.1", psk, v6(1), "::1");
    onTestFinished(() => { try { peer6.close(); } catch { /* (never bound) */ } });
    try { await peer6.start(); } catch (e) { ctx.skip(`this machine has no IPv6 loopback to bind (${(e as Error).message})`); }
    const to6 = { ...config, dns: [], publicKey: peer6.keys.publicKey };
    expect(await tunnel.setConfigAsync({ ...to6, endpoint: `[::1]:${peer6.port}` })).toEqual({ ok: true, value: undefined });
    expect(await s.run("/bin/tunneltest ping 10.9.0.1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 100000", 30_000)).toMatch(/^echo ok 100000 /);
    expect(peer6.seen.handshakes).toBe(1);
    expect(await tunnel.statusAsync()).toMatchObject({ state: "up", endpoint: `[::1]:${peer6.port}` });
    // six.test has an IPv6 address alone: reached there. two.test has both: reached by IPv4, where the first peer is.
    expect(await tunnel.setConfigAsync({ ...to6, endpoint: `six.test:${peer6.port}` })).toEqual({ ok: true, value: undefined });
    expect(await s.run("/bin/tunneltest ping fd00:9::1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect(peer6.seen.handshakes).toBe(2);
    const before = peer.seen.handshakes;
    expect(await tunnel.setConfigAsync({ ...config, dns: [], endpoint: `two.test:${peer.port}` })).toEqual({ ok: true, value: undefined });
    expect(await s.run("/bin/tunneltest ping 10.9.0.1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect([peer.seen.handshakes - before, peer6.seen.handshakes]).toEqual([1, 2]);
    await tunnel.clearAsync();
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
  }, 90_000);
});
