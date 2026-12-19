import { beforeEach, describe, expect, it } from "vitest";
import { FsOpenFlags, type Client, type FsDescriptor, type FsFilesystem } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const { read, write, create, exclusive, truncate, append, directory } = FsOpenFlags;

let root: FsDescriptor;

beforeEach(async () => {
  const kernel = new Kernel(createTestHost());
  await kernel.install(fileswitch);
  await kernel.install(memfs);
  let client!: Client;
  await kernel.install({
    manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/filesystem@0.3"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  const r = await (await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync();
  if (!r.ok) throw new Error("no root");
  root = r.value;
});

async function open(path: string, flags: number): Promise<FsDescriptor> {
  const r = await root.openAtAsync(path, flags, 0o644);
  if (!r.ok) throw new Error(`open ${path}: ${r.error}`);
  return r.value;
}

describe("MemFS", () => {
  it("creates, writes, reads back and seeks", async () => {
    const f = await open("a.txt", read | write | create);
    expect(await f.writeAsync(enc("hello world"))).toEqual({ ok: true, value: 11 });
    expect(await f.seekAsync(0n, "set")).toEqual({ ok: true, value: 0n });
    expect(dec(((await f.readAsync(5)) as { value: Uint8Array }).value)).toBe("hello");
    expect(dec(((await f.readAsync(100)) as { value: Uint8Array }).value)).toBe(" world");
    expect(((await f.readAsync(100)) as { value: Uint8Array }).value).toHaveLength(0);
    expect(await f.seekAsync(-5n, "end")).toEqual({ ok: true, value: 6n });
    expect(await f.seekAsync(-1n, "set")).toEqual({ ok: false, error: "inval" });
    expect(await f.statAsync()).toMatchObject({ ok: true, value: { kind: "regular", size: 11n, mode: 0o644 } });
  });

  it("reads at an offset in one call, leaving the position alone", async () => {
    const f = await open("r.txt", read | write | create);
    await f.writeAsync(enc("0123456789"));
    await f.seekAsync(2n, "set");
    expect(dec(((await f.readAtAsync(5n, 3)) as { value: Uint8Array }).value)).toBe("567");
    expect(((await f.readAtAsync(8n, 100)) as { value: Uint8Array }).value).toHaveLength(2);
    expect(((await f.readAtAsync(50n, 4)) as { value: Uint8Array }).value).toHaveLength(0);
    expect(dec(((await f.readAsync(2)) as { value: Uint8Array }).value)).toBe("23");
    const w = await open("r.txt", write);
    expect(await w.readAtAsync(0n, 1)).toEqual({ ok: false, error: "badf" });
  });

  it("writes at an offset in one call, leaving the position alone, and at the end for a file opened for appending", async () => {
    const f = await open("w.txt", read | write | create);
    await f.writeAsync(enc("0123456789"));
    await f.seekAsync(2n, "set");
    expect(await f.writeAtAsync(5n, enc("abc"))).toEqual({ ok: true, value: 3 });
    expect(await f.writeAtAsync(12n, enc("Z"))).toEqual({ ok: true, value: 1 });
    expect(await f.statAsync()).toMatchObject({ ok: true, value: { size: 13n } });
    expect(await f.seekAsync(0n, "cur")).toEqual({ ok: true, value: 2n });
    expect(dec(((await f.readAtAsync(0n, 13)) as { value: Uint8Array }).value)).toBe("01234abc89\0\0Z");
    const a = await open("w.txt", write | append);
    expect(await a.writeAtAsync(0n, enc("END"))).toEqual({ ok: true, value: 3 });
    expect(dec(((await f.readAtAsync(0n, 20)) as { value: Uint8Array }).value)).toBe("01234abc89\0\0ZEND");
    expect(await (await open("w.txt", read)).writeAtAsync(0n, enc("x"))).toEqual({ ok: false, error: "badf" });
  });

  it("shares content between descriptors but not positions", async () => {
    const a = await open("f", write | create);
    const b = await open("f", read);
    await a.writeAsync(enc("abc"));
    expect(dec(((await b.readAsync(10)) as { value: Uint8Array }).value)).toBe("abc");
    await a.writeAsync(enc("def"));
    expect(dec(((await b.readAsync(10)) as { value: Uint8Array }).value)).toBe("def");
  });

  it("honours open flags", async () => {
    expect(await root.openAtAsync("missing", read, 0)).toEqual({ ok: false, error: "noent" });
    const f = await open("f", write | create);
    await f.writeAsync(enc("12345"));
    expect(await f.readAsync(1)).toEqual({ ok: false, error: "badf" });
    expect(await root.openAtAsync("f", write | create | exclusive, 0)).toEqual({ ok: false, error: "exist" });
    expect(await (await open("f", read)).writeAsync(enc("x"))).toEqual({ ok: false, error: "badf" });

    const app = await open("f", write | append);
    await app.writeAsync(enc("67"));
    expect(await (await open("f", read)).statAsync()).toMatchObject({ value: { size: 7n } });

    await open("f", write | truncate);
    expect(await (await open("f", read)).statAsync()).toMatchObject({ value: { size: 0n } });
    expect(await root.openAtAsync("f", read | directory, 0)).toEqual({ ok: false, error: "notdir" });
  });

  it("grows files and sets their size", async () => {
    const f = await open("big", read | write | create);
    const block = new Uint8Array(50_000).fill(7);
    for (let i = 0; i < 5; i++) await f.writeAsync(block);
    expect(await f.statAsync()).toMatchObject({ value: { size: 250_000n } });
    expect(await f.setSizeAsync(10n)).toEqual({ ok: true, value: undefined });
    expect(await f.setSizeAsync(20n)).toEqual({ ok: true, value: undefined });
    await f.seekAsync(0n, "set");
    const all = ((await f.readAsync(100)) as { value: Uint8Array }).value;
    expect([...all]).toEqual([...new Uint8Array(10).fill(7), ...new Uint8Array(10)]);
  });

  it("makes, lists and removes directories", async () => {
    expect(await root.createDirAtAsync("d", 0o755)).toEqual({ ok: true, value: undefined });
    expect(await root.createDirAtAsync("d", 0o755)).toEqual({ ok: false, error: "exist" });
    expect(await root.createDirAtAsync("x/y", 0o755)).toEqual({ ok: false, error: "noent" });
    await open("d/one", write | create);
    await open("d/two", write | create);
    const d = await open("d", read | directory);
    expect(((await d.readDirAsync()) as { value: { name: string; kind: string }[] }).value.map((e) => `${e.name}:${e.kind}`)).toEqual(["one:regular", "two:regular"]);
    expect(await d.readAsync(1)).toEqual({ ok: false, error: "isdir" });
    expect(await root.openAtAsync("d", write, 0)).toEqual({ ok: false, error: "isdir" });
    expect(await root.statAtAsync("d")).toMatchObject({ value: { kind: "directory" } });
    expect(await root.statAtAsync("d/one/x")).toEqual({ ok: false, error: "notdir" });

    expect(await root.removeDirAtAsync("d")).toEqual({ ok: false, error: "notempty" });
    expect(await root.unlinkAtAsync("d")).toEqual({ ok: false, error: "isdir" });
    expect(await root.removeDirAtAsync("d/one")).toEqual({ ok: false, error: "notdir" });
    expect(await d.unlinkAtAsync("one")).toEqual({ ok: true, value: undefined });
    expect(await d.unlinkAtAsync("one")).toEqual({ ok: false, error: "noent" });
    await d.unlinkAtAsync("two");
    expect(await root.removeDirAtAsync("d")).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("d")).toEqual({ ok: false, error: "noent" });
  });

  it("resolves . and .. but never above the directory it was asked through", async () => {
    await root.createDirAtAsync("a", 0o755);
    await root.createDirAtAsync("a/b", 0o755);
    await open("a/b/f", write | create);
    expect(await root.statAtAsync("./a//b/../b/f")).toMatchObject({ ok: true });
    expect(await root.statAtAsync(".")).toMatchObject({ value: { kind: "directory" } });
    const b = await open("a/b", read | directory);
    expect(await b.statAtAsync("f")).toMatchObject({ ok: true });
    expect(await b.statAtAsync("../b/f")).toEqual({ ok: false, error: "perm" });
    expect(await b.statAtAsync("/a")).toEqual({ ok: false, error: "perm" });
    expect(await root.statAtAsync("..")).toEqual({ ok: false, error: "perm" });
  });

  it("keeps an unlinked file readable through an open descriptor", async () => {
    const f = await open("gone", read | write | create);
    await f.writeAsync(enc("still here"));
    await root.unlinkAtAsync("gone");
    await f.seekAsync(0n, "set");
    expect(dec(((await f.readAsync(100)) as { value: Uint8Array }).value)).toBe("still here");
  });
});

describe("MemFS rename", () => {
  it("renames and moves files and directories, replacing an existing file", async () => {
    await root.createDirAtAsync("a", 0o755);
    await root.createDirAtAsync("b", 0o755);
    await (await open("a/f", write | create)).writeAsync(enc("one"));
    await (await open("b/g", write | create)).writeAsync(enc("two"));
    expect(await root.renameAtAsync("a/f", "b/g")).toEqual({ ok: true, value: undefined });
    expect(dec(((await (await open("b/g", read)).readAsync(10)) as { value: Uint8Array }).value)).toBe("one");
    expect(await root.statAtAsync("a/f")).toEqual({ ok: false, error: "noent" });
    expect(await root.renameAtAsync("b", "a/moved")).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("a/moved/g")).toMatchObject({ ok: true });
  });

  it("refuses impossible renames", async () => {
    await root.createDirAtAsync("d", 0o755);
    await root.createDirAtAsync("d/sub", 0o755);
    await root.createDirAtAsync("full", 0o755);
    await open("full/x", write | create);
    await open("f", write | create);
    expect(await root.renameAtAsync("missing", "x")).toEqual({ ok: false, error: "noent" });
    expect(await root.renameAtAsync("d", "d/sub/inside")).toEqual({ ok: false, error: "inval" });
    expect(await root.renameAtAsync("d", "full")).toEqual({ ok: false, error: "notempty" });
    expect(await root.renameAtAsync("d", "f")).toEqual({ ok: false, error: "notdir" });
    expect(await root.renameAtAsync("f", "d")).toEqual({ ok: false, error: "isdir" });
    expect(await root.renameAtAsync("f", "nodir/f")).toEqual({ ok: false, error: "noent" });
    expect(await root.renameAtAsync("f", "f")).toEqual({ ok: true, value: undefined });
  });

  it("sets a file's date and permissions; a file with no write bit cannot be opened for writing", async () => {
    await open("f", write | create);
    expect(await root.setTimeAtAsync("f", 1_000_000_000n)).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("f")).toMatchObject({ value: { mtimeNs: 1_000_000_000n } });
    expect(await root.setModeAtAsync("f", 0o444)).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("f")).toMatchObject({ value: { mode: 0o444 } });
    expect(await root.openAtAsync("f", write, 0)).toEqual({ ok: false, error: "access" });
    expect((await root.openAtAsync("f", FsOpenFlags.read, 0)).ok).toBe(true);
    await root.setModeAtAsync("f", 0o644);
    expect((await root.openAtAsync("f", write, 0)).ok).toBe(true);
    // A file made read-only as it is created can still be written by whoever made it.
    expect((await root.openAtAsync("made", write | create, 0o444)).ok).toBe(true);
    expect(await root.setTimeAtAsync("missing", 1n)).toEqual({ ok: false, error: "noent" });
    expect(await root.setModeAtAsync("missing", 0o644)).toEqual({ ok: false, error: "noent" });
  });

  it("refuses to open for reading a file with no read bit; one created so is still the creator's", async () => {
    await open("w", write | create);
    await root.setModeAtAsync("w", 0o200);
    expect(await root.openAtAsync("w", FsOpenFlags.read, 0)).toEqual({ ok: false, error: "access" });
    expect((await root.openAtAsync("w", write, 0)).ok).toBe(true);
    expect((await root.openAtAsync("new", FsOpenFlags.read | write | create, 0o200)).ok).toBe(true);
  });

  it("changes an open file's own date and mode with an empty path, after it has lost its name", async () => {
    const f = await root.openAtAsync("gone", FsOpenFlags.read | write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    expect((await root.unlinkAtAsync("gone")).ok).toBe(true);
    expect(await f.value.setTimeAtAsync("", 0n)).toEqual({ ok: true, value: undefined });
    expect(await f.value.setModeAtAsync("", 0o600)).toEqual({ ok: true, value: undefined });
    expect(await f.value.statAsync()).toMatchObject({ value: { mtimeNs: 0n, mode: 0o600 } });
  });
});

describe("MemFS size and use", () => {
  async function tiny(spec: string): Promise<{ root: FsDescriptor }> {
    const kernel = new Kernel(createTestHost());
    await kernel.install(fileswitch, null, `/=${spec.split(" ")[0]!.split("=")[0]} /two=two`);
    await kernel.install(memfs, null, spec);
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const r = await (await client.lookupAsync<import("@ossys/abi").FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error("no root");
    return { root: r.value };
  }

  it("reports the volume's limit and what its files hold, in blocks", async () => {
    const { root: r } = await tiny("small=16k");
    expect(await r.statFsAsync()).toEqual({
      ok: true,
      value: { fsType: "memfs", label: "small", dev: expect.any(BigInt), blockSize: 4096, blocks: 4n, free: 4n, available: 4n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false },
    });
    const f = await r.openAtAsync("a", read | write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new Uint8Array(5000));
    expect(await r.statFsAsync()).toMatchObject({ value: { blocks: 4n, free: 2n, available: 2n } });
    expect(await f.value.statFsAsync()).toMatchObject({ value: { free: 2n } });
    // Truncating gives it back; so does removing a file.
    await f.value.setSizeAsync(0n);
    expect(await r.statFsAsync()).toMatchObject({ value: { free: 4n } });
    await f.value.writeAsync(new Uint8Array(100));
    expect(await r.unlinkAtAsync("a")).toEqual({ ok: true, value: undefined });
    expect(await r.statFsAsync()).toMatchObject({ value: { free: 4n } });
    // A file removed while open no longer counts, nor does writing to it.
    await f.value.writeAsync(new Uint8Array(100));
    expect(await r.statFsAsync()).toMatchObject({ value: { free: 4n } });
  });

  it("enforces the limit: a write that does not fit is cut short, then gets ENOSPC", async () => {
    const { root: r } = await tiny("small=8k");
    const f = await r.openAtAsync("a", read | write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    expect(await f.value.writeAsync(new Uint8Array(6000))).toEqual({ ok: true, value: 6000 });
    expect(await f.value.writeAsync(new Uint8Array(6000))).toEqual({ ok: true, value: 2192 });
    expect(await f.value.writeAsync(new Uint8Array(1))).toEqual({ ok: false, error: "nospc" });
    expect(await r.statFsAsync()).toMatchObject({ value: { blocks: 2n, free: 0n, available: 0n } });
    // Overwriting what is there needs no room; making a file bigger by setSize does.
    await f.value.seekAsync(0n, "set");
    expect(await f.value.writeAsync(new Uint8Array(100))).toEqual({ ok: true, value: 100 });
    expect(await f.value.setSizeAsync(9000n)).toEqual({ ok: false, error: "nospc" });
    // A second file has none either, until the first gives room.
    const g = await r.openAtAsync("b", write | create, 0o644);
    if (!g.ok) throw new Error(g.error);
    expect(await g.value.writeAsync(new Uint8Array(10))).toEqual({ ok: false, error: "nospc" });
    await f.value.setSizeAsync(100n);
    expect(await g.value.writeAsync(new Uint8Array(10))).toEqual({ ok: true, value: 10 });
    // A move that replaces a file frees its bytes.
    expect(await r.renameAtAsync("b", "a")).toEqual({ ok: true, value: undefined });
    expect(await r.statFsAsync()).toMatchObject({ value: { free: 1n } });
    // Truncating on open does too.
    const h = await r.openAtAsync("a", write | truncate, 0o644);
    expect(h.ok).toBe(true);
  });

  it("gives each volume a device number of its own, in every stat", async () => {
    const { root: r } = await tiny("one two");
    const dev = async (path: string) => ((await r.statAtAsync(path)) as { value: { dev: bigint } }).value.dev;
    expect(await dev(".")).toBeGreaterThanOrEqual(16n);
    expect(await dev("two")).toBeGreaterThanOrEqual(16n);
    expect(await dev("two")).not.toBe(await dev("."));
  });

  it("refuses a limit it cannot read", async () => {
    const kernel = new Kernel(createTestHost());
    await kernel.install(fileswitch);
    expect((await kernel.install(memfs, null, "x=lots")).ok).toBe(false);
  });
});
