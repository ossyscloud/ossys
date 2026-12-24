// A snapshot's table and packs (checkpoint-blocks.ts) on their own: only what changed is stored again, the tail goes
// into a pack once it passes 1 MiB, a pack mostly dead is written again once, and packs no table names are removed.
import { describe, expect, it } from "vitest";
import { collect, parseTable, readTable, writeTable, type PackStore, type Parts } from "../src/checkpoint-blocks.ts";
import { keep, PAGE } from "../src/checkpoint-memory.ts";

/** Packs in memory, counting what is written. */
function memoryPacks(): PackStore & { files: Map<string, Uint8Array>; written: number } {
  const files = new Map<string, Uint8Array>();
  return {
    dir: "/mem/packs", files, written: 0,
    async write(id, bytes) { files.set(id, bytes); this.written++; },
    async read(id) { const b = files.get(id); if (!b) throw new Error("noent"); return b; },
    async list() { return [...files.keys()]; },
    async remove(id) { files.delete(id); },
  };
}

/** A memory of `pages` pages, each of random bytes. */
function memory(pages: number): Uint8Array<ArrayBuffer> {
  const m = new Uint8Array(pages * PAGE);
  for (let at = 0; at < m.length; at += 65536) crypto.getRandomValues(m.subarray(at, Math.min(m.length, at + 65536)));
  return m;
}

async function partsOf(m: Uint8Array): Promise<Parts> {
  const kept = await keep(m.slice().buffer, null);
  return { json: JSON.stringify({ format: 4, processes: [{ state: { pid: 2, hash: "h" }, image: { memory: { $m: 0 } } }] }), blobs: [], bigs: [], memories: [{ id: "2 h", kept }] };
}

const short = () => new Error("not whole");
const body = (w: { parts: Uint8Array[] }) => { const all = new Uint8Array(w.parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of w.parts) { all.set(p, at); at += p.length; } return all; };
const gzipped = async (w: { parts: Uint8Array[] }) => new Uint8Array(await new Response(new Blob([body(w) as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
/** A table's memory read back, its pages from the packs. */
const readBack = async (w: { parts: Uint8Array[] }, packs: PackStore) => (await readTable(await gzipped(w), packs, short)).memories[0]!.bytes;

describe("the table and its packs", () => {
  it("stores only what changed: the first keeping's pages in packs, the next's few changed pages in the tail, read back byte for byte", async () => {
    const packs = memoryPacks();
    const m = memory(600);
    const first = await writeTable(await partsOf(m), null, packs);
    expect(first.packs.length).toBe(1);
    expect(await readBack(first, packs)).toEqual(m);
    // Three pages changed: no pack written, the three in the tail; the table names the same pack.
    for (const p of [5, 300, 599]) crypto.getRandomValues(m.subarray(p * PAGE, p * PAGE + 64));
    const second = await writeTable(await partsOf(m), first.known, packs);
    expect(second.packs).toEqual([]);
    expect(second.known.tail.size).toBe(3);
    expect([...second.known.packs.keys()]).toEqual(first.packs);
    expect(await readBack(second, packs)).toEqual(m);
    // (The table is far smaller than the pages: about 26 bytes a page, the tail's three pages beside.)
    expect(body(second).length).toBeLessThan(600 * 30 + 3 * PAGE + 2048);
  });

  it("writes the tail out as a pack once it passes 1 MiB, and a pack less than half named is written again, once", async () => {
    const packs = memoryPacks();
    const m = memory(600);
    let w = await writeTable(await partsOf(m), null, packs);
    const old = w.packs[0]!;
    // Two thirds of the pages changed: the tail passes 1 MiB and becomes a pack; the old pack, a third named, is
    // written again with what is still named in it.
    crypto.getRandomValues(m.subarray(0, 400 * PAGE).subarray(0, 65536));
    for (let p = 0; p < 400; p++) crypto.getRandomValues(m.subarray(p * PAGE, p * PAGE + 16));
    w = await writeTable(await partsOf(m), w.known, packs);
    expect(w.dropped).toBe(true);
    expect(w.known.packs.has(old)).toBe(false);
    expect(w.known.tail.size).toBe(0);
    expect(await readBack(w, packs)).toEqual(m);
    // Collection removes the pack no table names; the new table's packs stay.
    expect(await collect(packs, new Set(w.known.packs.keys()))).toBe(1);
    expect(packs.files.has(old)).toBe(false);
    expect(await readBack(w, packs)).toEqual(m);
  });

  it("a keeping lost at any step leaves the last table whole: a pack written for a table never stored is removed, one a waiting table names is not", async () => {
    const packs = memoryPacks();
    const m = memory(600);
    const first = await writeTable(await partsOf(m), null, packs);
    // A keeping that wrote its pack and was lost before its table was stored: the table in place still reads.
    for (let p = 0; p < 600; p++) crypto.getRandomValues(m.subarray(p * PAGE, p * PAGE + 16));
    const lost = await writeTable(await partsOf(m), first.known, packs);
    expect(lost.packs.length).toBeGreaterThan(0);
    const named = async (w: { parts: Uint8Array[] }) => new Set((await parseTable(await gzipped(w), short)).known.packs.keys());
    // (Collected with the table in place, and one waiting to be put in place that names the lost keeping's pack: both kept.)
    expect(await collect(packs, new Set([...await named(first), ...await named(lost)]))).toBe(0);
    // (With only the table in place: the orphan goes, and that table still reads whole.)
    expect(await collect(packs, await named(first))).toBe(lost.packs.length);
    expect((await readBack(first, packs)).length).toBe(m.length);
  });
});
