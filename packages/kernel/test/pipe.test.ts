// The kernel's pipes: what a reader and a writer are told without waiting (non-blocking I/O stands on it).
import { describe, expect, it } from "vitest";
import { err, ok, type Caller, type FsDescriptor } from "@ossys/abi";
import { createFifo, createPipe, createSocketPair, pipeContents, type Carrier } from "../src/pipe.ts";

const caller: Caller = { id: 1, kind: "process", name: "test", onInterrupt: () => () => {} };

describe("pipes", () => {
  it("say how much a write would take without waiting, and wait for room", async () => {
    const [reader, writer] = createPipe();
    expect(await writer.waitWritable!(0, caller)).toEqual(ok(65536));
    expect(await writer.write(new Uint8Array(65000), caller)).toEqual(ok(65000));
    expect(await writer.waitWritable!(0, caller)).toEqual(ok(536));
    expect(await writer.write(new Uint8Array(536), caller)).toEqual(ok(536));
    // Full: 0 at once, or 0 when a timeout passes.
    expect(await writer.waitWritable!(0, caller)).toEqual(ok(0));
    expect(await writer.waitWritable!(20, caller)).toEqual(ok(0));
    // A read makes room, and a waiting writer hears of it.
    const waiting = writer.waitWritable!(-1, caller);
    expect((await reader.read(100, caller)).ok).toBe(true);
    expect(await waiting).toEqual(ok(100));
    // Nobody reads any more: a write would fail at once.
    await reader.drop!();
    expect(await writer.waitWritable!(-1, caller)).toEqual(err("pipe"));
  });

  it("say whether a read would wait", async () => {
    const [reader, writer] = createPipe();
    expect(await reader.waitReadable(0, caller)).toEqual(ok(false));
    await writer.write(new Uint8Array([1]), caller);
    expect(await reader.waitReadable(0, caller)).toEqual(ok(true));
    await reader.read(1, caller);
    await writer.drop!();
    // End of file is readable: the read does not wait.
    expect(await reader.waitReadable(0, caller)).toEqual(ok(true));
  });

  it("are given the stop of a waiting writer by a signal", async () => {
    let stop: (() => void) | null = null;
    const interruptible: Caller = { ...caller, onInterrupt: (s) => { stop = s; return () => { stop = null; }; } };
    const [, writer] = createPipe();
    await writer.write(new Uint8Array(65536), caller);
    const waiting = writer.waitWritable!(-1, interruptible);
    stop!();
    expect(await waiting).toEqual(err("intr"));
  });

  it("hold what F_SETPIPE_SZ sets, from 4 KiB to 1 MiB, never less than is waiting, for both ends", async () => {
    const [reader, writer] = createPipe();
    expect(await reader.pipeCapacity!(caller)).toEqual(ok(65536));
    expect(await writer.setPipeCapacity!(4095, caller)).toEqual(err("inval"));
    expect(await writer.setPipeCapacity!((1 << 20) + 1, caller)).toEqual(err("inval"));
    expect(await reader.setPipeCapacity!(1 << 20, caller)).toEqual(ok(1 << 20));
    expect(await writer.pipeCapacity!(caller)).toEqual(ok(1 << 20));
    // A mebibyte goes in with nobody reading.
    expect(await writer.write(new Uint8Array(1 << 20), caller)).toEqual(ok(1 << 20));
    expect(await writer.waitWritable!(0, caller)).toEqual(ok(0));
    expect(pipeContents(writer)!.capacity).toBe(1 << 20);
    expect(await writer.setPipeCapacity!(65536, caller)).toEqual(err("busy"));
    expect((await reader.read(1 << 20, caller)).ok).toBe(true);
    expect(await writer.setPipeCapacity!(4096, caller)).toEqual(ok(4096));
    expect(await writer.waitWritable!(0, caller)).toEqual(ok(4096));
  });

  it("let a writer waiting for room go on when the pipe is made larger", async () => {
    const [reader, writer] = createPipe();
    const writing = writer.write(new Uint8Array(100_000), caller);
    await new Promise((r) => setTimeout(r, 10));
    expect(pipeContents(reader)!.bytes.length).toBe(65536);
    expect(await writer.setPipeCapacity!(131072, caller)).toEqual(ok(131072));
    expect(await writing).toEqual(ok(100_000));
    expect(pipeContents(reader)!.bytes.length).toBe(100_000);
  });

  it("give a named pipe its 64 KiB again once its last end has closed", async () => {
    const fifo = createFifo({ kind: "fifo", size: 0n, mtimeNs: 0n, mode: 0o600, ino: 1n, dev: 1n, nlink: 1 }, () => {});
    const r = fifo.open(true, false), w = fifo.open(false, true);
    expect(await w.setPipeCapacity!(262144, caller)).toEqual(ok(262144));
    expect(await r.pipeCapacity!(caller)).toEqual(ok(262144));
    await r.drop!(); await w.drop!();
    expect(await fifo.open(true, true).pipeCapacity!(caller)).toEqual(ok(65536));
  });
});

describe("socket pairs carrying handles (SCM_RIGHTS)", () => {
  /** A carrier that holds strings, and remembers what it let go of. */
  const carrier = () => {
    const released: unknown[] = [];
    const c: Carrier = { hold: (hs) => hs.map((h) => `held ${String(h)}`), release: (held) => { released.push(...held); }, give: (held) => held as unknown as FsDescriptor[] };
    return { c, released };
  };
  const bytes = (s: string) => new TextEncoder().encode(s);
  const handles = (...names: string[]) => names as unknown as FsDescriptor[];

  it("deliver handles with the bytes they were sent with, and never read past them", async () => {
    const { c, released } = carrier();
    const [a, b] = createSocketPair(false, c);
    await a.write(bytes("ab"), caller);
    expect(await a.sendWith!(bytes("cd"), handles("x", "y"), bytes("notes"), caller)).toEqual(ok(2));
    await a.write(bytes("ef"), caller);
    // A read that has bytes already stops before the ones with handles...
    expect(await b.receiveWith!(10, caller)).toEqual(ok({ data: bytes("ab"), handles: [], notes: new Uint8Array(0) }));
    // ... and one that takes them stops after them.
    expect(await b.receiveWith!(10, caller)).toEqual(ok({ data: bytes("cd"), handles: ["held x", "held y"], notes: bytes("notes") }));
    expect(await b.receiveWith!(10, caller)).toEqual(ok({ data: bytes("ef"), handles: [], notes: new Uint8Array(0) }));
    expect(released).toEqual([]);
  });

  it("let go of handles a plain read passes over, or that are never read", async () => {
    const { c, released } = carrier();
    const [a, b] = createSocketPair(true, c);
    await a.sendWith!(bytes("one"), handles("p"), new Uint8Array(0), caller);
    await a.sendWith!(bytes("two"), handles("q"), new Uint8Array(0), caller);
    expect(await b.read(10, caller)).toEqual(ok(bytes("one")));
    expect(released).toEqual(["held p"]);
    await b.drop!();
    expect(released).toEqual(["held p", "held q"]);
    // Nothing to write into any more: the handles go back at once.
    expect(await a.sendWith!(bytes("three"), handles("r"), new Uint8Array(0), caller)).toEqual(err("pipe"));
    expect(released).toEqual(["held p", "held q", "held r"]);
  });
});
