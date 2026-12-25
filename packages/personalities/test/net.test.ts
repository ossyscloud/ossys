// Sockets through the whole stack in Node: programs in worker threads, the POSIX personality,
// the Net module, and a relay (the fake one written to the protocol document, or the real
// helper if it is in the tree), with real loopback servers on this machine.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client, KernelProcess, TunnelTunnel, TunnelTunnelConfig } from "@ossys/abi";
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

const tunneld = new URL("../../../.cache/ports/out/bin/tunneld", import.meta.url);
describe.skipIf(!existsSync(tunneld))("a WireGuard tunnel (tunneld), to a peer of the tests' own through the fake relay", () => {
  let s: Stack;
  let relay: FakeRelay;
  let servers: Awaited<ReturnType<typeof loopbackServers>>;
  let peer: WgPeer;
  let tunnel: TunnelTunnel;
  let procs: KernelProcess;
  const own = keyPair(), psk = new Uint8Array(32).map((_, i) => i * 11 + 3);
  const tunneldPid = () => s.kernel.processes().find((p) => p.name.includes("tunneld"))?.pid;
  const v4 = (t: string) => Uint8Array.from(t.split(".").map(Number));
  let config: TunnelTunnelConfig;
  const resolves = () => relay.received.filter((f) => f.op === 0x08).length;

  beforeAll(async () => {
    relay = new FakeRelay();
    servers = await loopbackServers();
    peer = new WgPeer(own.publicKey, "10.9.0.1", psk);
    peer.names.set("inside.test", "10.9.0.1");
    await peer.start();
    config = {
      privateKey: own.privateKey, addresses: [{ ip: v4("10.9.0.2"), bits: 32 }], dns: [v4("10.9.0.1")], mtu: 1420, publicKey: peer.keys.publicKey,
      presharedKey: psk, endpoint: `127.0.0.1:${peer.port}`, allowedIps: [{ ip: v4("10.9.0.0"), bits: 24 }], keepalive: 1,
    };
    s = await bootStack({ "bin/tunneltest": new URL("posix/tunneltest.wasm", programs), "bin/tunneld": tunneld, "sys/services/tunnel.json": new URL("../../image/root/sys/services/tunnel.json", import.meta.url), ...ETC },
      { net: relay.port(), options: [["network.token", relay.token]] });
    expect((await s.kernel.load("services")).ok).toBe(true);
    let client!: Client;
    await s.kernel.install({ manifest: { title: "TunnelTest", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.2", "ossys:kernel/process@0.2"] }, init: (ctx) => { client = ctx.client; return {}; } });
    tunnel = await client.lookupAsync<TunnelTunnel>("ossys:tunnel/tunnel@0.2");
    procs = await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
  }, 30_000);
  afterAll(async () => { relay?.kill(); peer?.close(); await servers?.close(); });

  it("costs nothing until a tunnel is set, and starts nothing until a tunnelled address is used", async () => {
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
    expect(await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 1000`, 30_000)).toMatch(/^echo ok 1000 /);
    expect(await tunnel.setConfigAsync({ ...config, privateKey: new Uint8Array(31) })).toEqual({ ok: false, error: "the private key must be 32 bytes" });
    expect(await tunnel.setConfigAsync(config)).toEqual({ ok: true, value: undefined });
    expect(await tunnel.statusAsync()).toMatchObject({ state: "idle", allowedIps: ["10.9.0.0/24"], dns: ["10.9.0.1"] });
    expect(await tunnel.publicKeyAsync()).toBe(Buffer.from(own.publicKey).toString("base64"));
    expect(tunneldPid()).toBe(undefined);
    expect(await s.run("services Tunnel")).toMatch(/^Tunnel +0\.2\.0 +declared/m);
  }, 60_000);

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
    expect([resolves() - asked, peer.seen.questions]).toEqual([0, ["inside.test", "echo.test"]]);
    // Nothing for 127.0.0.1 went into the tunnel; a port nothing listens on is refused from inside it.
    expect([...peer.seen.destinations]).toEqual(["10.9.0.1"]);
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

  it("refuses, never leaks, while it is on and not working: no handshake means connections and names fail, saying why", async () => {
    expect(await tunnel.setConfigAsync({ ...config, publicKey: keyPair().publicKey })).toEqual({ ok: true, value: undefined });
    const asked = resolves(), questions = peer.seen.questions.length;
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 7 10", 40_000)).toMatch(/^echo: connect: (Connection timed out|Operation timed out)/);
    expect(await tunnel.statusAsync()).toMatchObject({ state: "failed", message: expect.stringMatching(/^no handshake with the tunnel's peer/) });
    expect(await s.run("/bin/tunneltest name echo.test", 60_000)).toMatch(/^name: /);
    expect([resolves() - asked, peer.seen.questions.length - questions, peer.seen.handshakes]).toEqual([0, 0, 2]);
    expect(s.host.logs.some((l) => /10\.9\.0\.1 is in the tunnel's AllowedIPs, and the tunnel is not working|no DNS server through the tunnel answered/.test(l))).toBe(true);
  }, 120_000);

  it("with AllowedIPs 0.0.0.0/0 carries everything but the machine's own addresses", async () => {
    peer.exit = true;
    expect(await tunnel.setConfigAsync({ ...config, dns: [], allowedIps: [{ ip: v4("0.0.0.0"), bits: 0 }, { ip: new Uint8Array(16), bits: 0 }] })).toEqual({ ok: true, value: undefined });
    expect(await s.run("/bin/tunneltest echo 192.0.2.10 7 100000", 30_000)).toMatch(/^echo ok 100000 /);
    expect(await s.run("/bin/tunneltest udp 198.51.100.7 7", 30_000)).toMatch(/^udp echo ok \d+ us from 198\.51\.100\.7:7\n/);
    expect(await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 1000`, 30_000)).toMatch(/^echo ok 1000 /);
    expect([...peer.seen.destinations].sort()).toEqual(["10.9.0.1", "192.0.2.10", "198.51.100.7"]);
    await tunnel.clearAsync();
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
    await expect.poll(tunneldPid, { timeout: 10_000 }).toBe(undefined);
  }, 90_000);
});
