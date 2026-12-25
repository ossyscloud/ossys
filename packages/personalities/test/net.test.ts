// Sockets through the whole stack in Node: programs in worker threads, the POSIX personality,
// the Net module, and a relay (the fake one written to the protocol document, or the real
// helper if it is in the tree), with real loopback servers on this machine.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client, TunnelTunnel, TunnelTunnelConfig } from "@ossys/abi";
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
  const own = keyPair(), psk = new Uint8Array(32).map((_, i) => i * 11 + 3);
  const tunneldRunning = () => s.kernel.processes().some((p) => p.name.includes("tunneld"));

  beforeAll(async () => {
    relay = new FakeRelay();
    servers = await loopbackServers();
    peer = new WgPeer(own.publicKey, "10.9.0.1", psk);
    await peer.start();
    s = await bootStack({ "bin/tunneltest": new URL("posix/tunneltest.wasm", programs), "bin/tunneld": tunneld, "sys/services/tunnel.json": new URL("../../image/root/sys/services/tunnel.json", import.meta.url), ...ETC },
      { net: relay.port(), options: [["network.token", relay.token]] });
    expect((await s.kernel.load("services")).ok).toBe(true);
    let client!: Client;
    await s.kernel.install({ manifest: { title: "TunnelTest", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:tunnel/tunnel@0.1"] }, init: (ctx) => { client = ctx.client; return {}; } });
    tunnel = await client.lookupAsync<TunnelTunnel>("ossys:tunnel/tunnel@0.1");
  }, 30_000);
  afterAll(async () => { relay?.kill(); peer?.close(); await servers?.close(); });

  it("costs nothing until a tunnel is set, and starts nothing until a tunnelled address is used", async () => {
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
    expect(await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 1000`, 30_000)).toMatch(/^echo ok 1000 /);
    const config: TunnelTunnelConfig = {
      privateKey: own.privateKey, addresses: [{ ip: Uint8Array.of(10, 9, 0, 2), bits: 32 }], dns: [], mtu: 1420, publicKey: peer.keys.publicKey,
      presharedKey: psk, endpoint: `127.0.0.1:${peer.port}`, allowedIps: [{ ip: Uint8Array.of(10, 9, 0, 0), bits: 24 }], keepalive: 1,
    };
    expect(await tunnel.setConfigAsync({ ...config, privateKey: new Uint8Array(31) })).toEqual({ ok: false, error: "the private key must be 32 bytes" });
    expect(await tunnel.setConfigAsync(config)).toEqual({ ok: true, value: undefined });
    expect(await tunnel.statusAsync()).toMatchObject({ state: "idle", allowedIps: ["10.9.0.0/24"] });
    expect(tunneldRunning()).toBe(false);
    expect(await s.run("services Tunnel")).toMatch(/^Tunnel +0\.1\.0 +declared/m);
  }, 60_000);

  it("pings, and carries a TCP connection both ways, through the tunnel; elsewhere goes by the relay untouched", async () => {
    expect(await s.run("/bin/tunneltest ping 10.9.0.1", 30_000)).toMatch(/^ping ok \d+ us/);
    expect(peer.seen.handshakes).toBe(1);
    expect(peer.seen.echoes).toBe(1);
    expect(tunneldRunning()).toBe(true);
    const through = await s.run("/bin/tunneltest echo 10.9.0.1 7 4000000", 60_000);
    expect(through).toMatch(/^echo ok 4000000 /);
    expect(peer.seen.connections).toBe(1);
    const outside = await s.run(`/bin/tunneltest echo 127.0.0.1 ${servers.tcp} 4000000`, 60_000);
    expect(outside).toMatch(/^echo ok 4000000 /);
    if (process.env.TUNNEL_SHOW) console.log(`through the tunnel: ${through.trim()}; by the relay alone: ${outside.trim()}`);
    // Nothing for 127.0.0.1 went into the tunnel; UDP into it is refused (not built yet), never sent outside it.
    expect([...peer.seen.destinations]).toEqual(["10.9.0.1"]);
    expect(await s.run("/bin/tunneltest udp 10.9.0.5 7")).toMatch(/^udp refused: Network unreachable/);
    expect(await s.run("/bin/tunneltest echo 10.9.0.1 9 10", 30_000)).toMatch(/^echo: connect: Connection refused/);
  }, 120_000);

  it("keeps the tunnel alive (PersistentKeepalive), and says how it stands", async () => {
    const before = peer.seen.keepalives;
    await new Promise((r) => setTimeout(r, 2600));
    expect(peer.seen.keepalives - before).toBeGreaterThanOrEqual(2);
    const st = await tunnel.statusAsync();
    expect(st).toMatchObject({ state: "up", endpoint: `127.0.0.1:${peer.port}`, message: "" });
    expect(st.handshakeAgeMs).toBeGreaterThanOrEqual(0n);
    expect(st.sent > 4_000_000n && st.received > 4_000_000n).toBe(true);
    // Off: the service ends, and AllowedIPs go as without a tunnel (here: nowhere, through the relay).
    expect(await tunnel.setOnAsync(false)).toEqual({ ok: true, value: undefined });
    await expect.poll(tunneldRunning, { timeout: 10_000 }).toBe(false);
    await tunnel.clearAsync();
    expect(await tunnel.statusAsync()).toMatchObject({ state: "none" });
  }, 60_000);
});
