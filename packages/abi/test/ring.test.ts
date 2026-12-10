import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { createCallBuffer, parseReply, parseRequest, replyHeader, requestHeader, Ring, RingConn } from "../src/index.ts";

describe("Ring", () => {
  it("carries frames in order and wraps around", () => {
    const ring = new Ring(createCallBuffer(64), "request");
    for (let round = 0; round < 50; round++) {
      const a = new Uint8Array(17).fill(round);
      const b = new Uint8Array(9).fill(round + 1);
      expect(ring.tryWrite(a)).toBe(true);
      expect(ring.tryWrite(b.subarray(0, 4), b.subarray(4))).toBe(true);
      expect(ring.tryRead()).toEqual(a);
      expect(ring.tryRead()).toEqual(b);
      expect(ring.tryRead()).toBeNull();
    }
  });

  it("refuses a frame when full, and one that could never fit", () => {
    const ring = new Ring(createCallBuffer(64), "reply");
    expect(ring.tryWrite(new Uint8Array(40))).toBe(true);
    expect(ring.tryWrite(new Uint8Array(40))).toBe(false);
    ring.tryRead();
    expect(ring.tryWrite(new Uint8Array(40))).toBe(true);
    expect(() => ring.tryWrite(new Uint8Array(61))).toThrow(RangeError);
    expect(() => createCallBuffer(100)).toThrow(RangeError);
  });

  it("keeps the two directions apart", () => {
    const sab = createCallBuffer(64);
    new Ring(sab, "request").tryWrite(new Uint8Array([1]));
    expect(new Ring(sab, "reply").tryRead()).toBeNull();
    expect(new Ring(sab, "request").tryRead()).toEqual(new Uint8Array([1]));
  });

  it("frames requests and replies", () => {
    const req = parseRequest(new Uint8Array([...requestHeader(7, 8, 9), 1, 2]));
    expect(req).toEqual({ callId: 7, methodId: 8, handle: 9, args: new Uint8Array([1, 2]) });
    expect(parseRequest(new Uint8Array(3))).toBeNull();
    expect(parseReply(new Uint8Array([...replyHeader(7, "revoked"), 5]))).toEqual({ callId: 7, status: "revoked", payload: new Uint8Array([5]) });
  });
});

/** A stand-in kernel: echoes each request's arguments back, with the method id as status check. */
async function serve(sab: SharedArrayBuffer, stop: { done: boolean }) {
  const requests = new Ring(sab, "request");
  const replies = new Ring(sab, "reply");
  while (!stop.done) {
    const tail = requests.sampleTail();
    const frame = requests.tryRead();
    if (!frame) { await Promise.race([requests.dataAfter(tail), new Promise((r) => setTimeout(r, 20))]); continue; }
    const req = parseRequest(frame)!;
    const header = replyHeader(req.callId, req.methodId === req.handle + 1 ? "ok" : "fault");
    for (;;) {
      const head = replies.sampleHead();
      if (replies.tryWrite(header, req.args)) break;
      await replies.roomAfter(head);
    }
  }
}

describe("RingConn", () => {
  it("makes blocking calls from a worker thread, including ones that fill the ring", async () => {
    const sab = createCallBuffer(1024);
    const stop = { done: false };
    const serving = serve(sab, stop);
    const worker = new Worker(new URL("./fixtures/ring-client.ts", import.meta.url), { workerData: { sab, calls: 200, size: 700 } });
    const results = await new Promise<string[]>((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
    stop.done = true;
    await serving;
    expect(results).toHaveLength(200);
    results.forEach((r, i) => expect(r).toBe(`ok:700:${i & 0xff}`));
  });

  it("makes concurrent async calls and matches replies to callers", async () => {
    const sab = createCallBuffer(4096);
    const stop = { done: false };
    const serving = serve(sab, stop);
    const conn = new RingConn(sab);
    const replies = await Promise.all(Array.from({ length: 50 }, (_, i) => conn.callAsync(i + 1, i, new Uint8Array([i]))));
    stop.done = true;
    await serving;
    replies.forEach((r, i) => expect([r.status, r.payload[0]]).toEqual(["ok", i]));
  });

  it("refuses a call too large for the ring without sending it", () => {
    const conn = new RingConn(createCallBuffer(64));
    expect(conn.call(1, 0, new Uint8Array(100)).status).toBe("too-large");
  });
});
