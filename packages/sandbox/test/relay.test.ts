// The relay of a Node process's calls between the sandbox's call buffer and the kernel's: calls and
// replies, the header words the kernel reads, and signals both ways, over a MessageChannel as between the two origins.
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { createCallBuffer, Endpoint, HEADER_WORDS, ORPHAN_PARENT, PARENT_WORD, RingConn } from "../../abi/src/index.ts";
import { kernelHalf, sandboxHalf } from "../src/relay.ts";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await tick(5)) if (Date.now() > end) throw new Error("timed out");
}

function pair() {
  const kernelSab = createCallBuffer(1 << 16), sandboxSab = createCallBuffer(1 << 16);
  const kernel = new Int32Array(kernelSab, 0, HEADER_WORDS), sandbox = new Int32Array(sandboxSab, 0, HEADER_WORDS);
  const channel = new MessageChannel();
  const seen: number[] = [];
  // (What the kernel does with a call: answers with the method id and the arguments, reversed.)
  const endpoint = new Endpoint(kernelSab, async (methodId, _handle, args) => { seen.push(methodId); return { status: "ok", payload: Uint8Array.from([methodId, ...[...args].reverse()]) }; });
  const crashes: string[] = [];
  let ended = false;
  const stopKernel = kernelHalf(kernelSab, channel.port1 as unknown as MessagePort, (why) => crashes.push(why));
  const half = sandboxHalf(sandboxSab, channel.port2 as unknown as MessagePort, () => { ended = true; });
  return { kernel, sandbox, conn: new RingConn(sandboxSab), seen, crashes, ended: () => ended, half, stop: () => { stopKernel(); endpoint.stop(); } };
}

describe("a Node process's relay", () => {
  it("carries calls and their replies, large and many at once, in order", async () => {
    const p = pair();
    const big = new Uint8Array(40_000).map((_, i) => i & 0xff);
    const replies = await Promise.all([p.conn.callAsync(7, 0, Uint8Array.of(1, 2, 3)), p.conn.callAsync(8, 0, big), ...Array.from({ length: 20 }, (_, i) => p.conn.callAsync(9 + i, 0, new Uint8Array(4000)))]);
    expect([...replies[0]!.payload]).toEqual([7, 3, 2, 1]);
    expect(replies[1]!.payload.length).toBe(40_001);
    expect(replies[1]!.payload[1]).toBe(big[big.length - 1]);
    expect(replies.slice(2).map((r) => r.payload[0])).toEqual(Array.from({ length: 20 }, (_, i) => 9 + i));
    p.stop();
    // (The kernel's half tells the sandbox's that the process is over.)
    await until(p.ended);
  });

  it("brings the header words the kernel reads to its copy, with calls and when they change", async () => {
    const p = pair();
    Atomics.store(p.sandbox, 5, 33); Atomics.store(p.sandbox, 6, 123456); Atomics.store(p.sandbox, 7, 0);
    await p.conn.callAsync(1, 0, new Uint8Array());
    expect([Atomics.load(p.kernel, 5), Atomics.load(p.kernel, 6), Atomics.load(p.kernel, 7)]).toEqual([33, 123456, 0]);
    // A process computing without calling: its running stamp still reaches the kernel.
    Atomics.store(p.sandbox, 7, 987654321);
    await until(() => Atomics.load(p.kernel, 7) === 987654321);
    p.stop();
  });

  it("delivers signals, clears in the kernel's copy what the process took, and loses none raised again", async () => {
    const p = pair();
    const SIGINT = 1 << 1, SIGTERM = 1 << 14;
    Atomics.or(p.kernel, 4, SIGINT);
    Atomics.notify(p.kernel, 4);
    await until(() => (Atomics.load(p.sandbox, 4) & SIGINT) !== 0);
    // The process takes it; its next call says so, and the kernel's copy is cleared.
    Atomics.and(p.sandbox, 4, ~SIGINT);
    await p.conn.callAsync(1, 0, new Uint8Array());
    await until(() => (Atomics.load(p.kernel, 4) & SIGINT) === 0);
    // Raised again before the process's report of an earlier word arrives: still delivered, still pending in the kernel.
    Atomics.or(p.kernel, 4, SIGTERM);
    Atomics.notify(p.kernel, 4);
    await until(() => (Atomics.load(p.sandbox, 4) & SIGTERM) !== 0);
    expect(Atomics.load(p.kernel, 4) & SIGTERM).toBe(SIGTERM);
    // The kernel taking one back itself (a default action) takes it from the process's word too.
    Atomics.and(p.kernel, 4, ~SIGTERM);
    Atomics.or(p.kernel, 4, SIGINT);
    Atomics.notify(p.kernel, 4);
    await until(() => (Atomics.load(p.sandbox, 4) & (SIGTERM | SIGINT)) === SIGINT);
    p.stop();
  });

  it("tells the process that its parent has ended", async () => {
    const p = pair();
    Atomics.store(p.kernel, PARENT_WORD, ORPHAN_PARENT);
    Atomics.notify(p.kernel, PARENT_WORD);
    await until(() => Atomics.load(p.sandbox, PARENT_WORD) === ORPHAN_PARENT);
    p.stop();
  });

  it("passes on why the process's worker failed", async () => {
    const p = pair();
    p.half.crash("the worker failed");
    await until(() => p.crashes.length === 1);
    expect(p.crashes).toEqual(["the worker failed"]);
    p.stop();
  });
});
