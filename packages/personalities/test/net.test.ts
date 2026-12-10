// Sockets through the whole stack in Node: programs in worker threads, the POSIX personality,
// the Net module, and a relay (the fake one written to the protocol document, or the real
// helper if it is in the tree), with real loopback servers on this machine.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeRelay as FakeRelay, startWsServer } from "@ossys/modules/node";
import { ETC, helper, loopbackServers, nodeNet, startHelper } from "./net-helpers.ts";
import { bootStack, type Stack } from "./stack.ts";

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
