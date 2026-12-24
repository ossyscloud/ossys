// A snapshot of format 4 as it is stored: the Checkpoint module's (checkpoint.ts), apart so that it can be tested on its own.
//
// A snapshot is a table and packs. The table (`processes`, sealed as before) is the snapshot's JSON, and for each process's
// memory its table: one byte a page (ZERO, PROGRAM, STORED, as `keep` says) and, for each stored page, the name it is
// stored by (the first 16 bytes of its SHA-256) and its fast hash (`fastHash`). The pages themselves, each stored once
// whoever has it, are in packs (`packs/<id>` beside the table: a random 128-bit id, written once and never changed),
// about 8 MiB of pages each, or in the table's own tail (up to 1 MiB of pages not yet in a pack). A byte array of 256 KiB
// or more (a program carried from a memory volume, a full pipe) is stored as one entry the same way, by its SHA-256.
//
// A keeping compares each page's fast hash with what the last keeping of the same process (its pid and its program's
// hash) had at that page: an unchanged page keeps its name without its SHA-256 being taken again; a changed one is named
// afresh, and stored only if no pack or the tail has that name already. So a keeping writes the table and, only when the
// tail would pass 1 MiB, a pack. The table names every pack it needs, with each one's index, so the next keeping knows
// what is stored where without reading a pack. A pack less than half of whose bytes are still named is written again
// (what is named in it goes to the tail, or a new pack) at most once a keeping. Packs no table names any more are
// removed by `collect`, which the caller runs once the new table is in its place.
//
// The table (format 4): "OSSYS-SNAPSHOT 4\n", then gzipped: a 32-bit length and the snapshot as JSON (each small byte
// array {"$b": n}, each large one {"$k": n}, each memory {"$m": n}); a 32-bit length and the memories' tables as JSON
// ({size, kinds, keys, sums, program?}, arrays as {"$b": n}); a 32-bit length and where things are as JSON ({session,
// keeping?, big: [[key, length]...], packs: [{id, keys, lens}...], tail: {keys, lens, data}}); then the byte arrays, each
// a 32-bit length and its bytes. A pack: "OSSYS-PACK 1\n", then gzipped: a 32-bit count, the keys (16 bytes each), the
// lengths (32 bits each), and the entries' bytes one after another; sealed, when the table is, under the same key, bound
// to the session's id and its own.
import { gunzip, gzip, PAGE, STORED, type KeptMemory } from "./checkpoint-memory.ts";

/** How much the tail holds before it is written out as a pack (uncompressed). */
export const TAIL_MOST = 1 << 20;
/** How much of entries one pack holds at most (uncompressed). */
export const PACK_MOST = 8 << 20;
/** A byte array at least this long is stored as an entry by its SHA-256, not in the table. */
export const BIG = 256 << 10;
const KEY = 16;
const PACK_MAGIC = "OSSYS-PACK 1\n";
export const TABLE_FORMAT = 4;
export const TABLE_MAGIC = `OSSYS-SNAPSHOT ${TABLE_FORMAT}\n`;

/**
 * Where a snapshot's packs are kept: a directory of files named by their ids. `binding`, what a sealed pack is bound
 * to besides its id (the session's id); a store that does not seal ignores it.
 */
export interface PackStore {
  dir: string;
  write(id: string, bytes: Uint8Array, binding: string): Promise<void>;
  read(id: string, binding: string): Promise<Uint8Array>;
  list(): Promise<string[]>;
  remove(id: string): Promise<void>;
}

/** What a table says is stored where, and of each memory what the next keeping compares against. */
export interface Known {
  /** The session's id: what its packs are bound to; made at its first keeping, unchanged by a rename. */
  session: string;
  /** Each pack the table names: its entries' bytes in all (those no longer named too). */
  packs: Map<string, { size: number }>;
  /** Each key in a pack: which. */
  where: Map<string, string>;
  tail: Map<string, Uint8Array>;
  /** By "<pid> <program's hash>": each page's key ("" if not stored) and fast hash (two numbers a page). */
  memories: Map<string, { keys: string[]; sums: Uint32Array }>;
  /** What the table binds the session's other sealed parts to (see `Bound`). */
  keeping?: Bound;
}

/** The ids of the sealed parts kept with a table (the files archive, session.json's sealed part): null, none kept. */
export interface Bound { files: string | null; session: string | null }

export const hex = (b: Uint8Array): string => { let s = ""; for (const x of b) s += x.toString(16).padStart(2, "0"); return s; };
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
export const randomId = (): string => hex(crypto.getRandomValues(new Uint8Array(16)));
const u32 = (n: number): Uint8Array => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const lensOf = (lens: number[]): Uint8Array => { const b = new Uint8Array(lens.length * 4), v = new DataView(b.buffer); lens.forEach((n, i) => v.setUint32(i * 4, n, true)); return b; };
const lensFrom = (b: Uint8Array): number[] => { const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out: number[] = []; for (let i = 0; i + 4 <= b.length; i += 4) out.push(v.getUint32(i, true)); return out; };
const keysOf = (keys: string[]): Uint8Array => { const b = new Uint8Array(keys.length * KEY); keys.forEach((k, i) => b.set(unhex(k), i * KEY)); return b; };
const keysFrom = (b: Uint8Array): string[] => { const out: string[] = []; for (let i = 0; i + KEY <= b.length; i += KEY) out.push(hex(b.subarray(i, i + KEY))); return out; };
const plain = (b: Uint8Array): Uint8Array<ArrayBuffer> => (b.buffer instanceof ArrayBuffer ? b as Uint8Array<ArrayBuffer> : b.slice());

/** A name to store bytes by: the first 16 bytes of their SHA-256. */
export async function keyOf(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", plain(bytes))).subarray(0, KEY));
}

/** Names for many pieces at once, a few hundred digests in flight at a time. */
async function keysFor(pieces: Uint8Array[]): Promise<string[]> {
  const out: string[] = new Array<string>(pieces.length);
  for (let i = 0; i < pieces.length; i += 256) {
    const got = await Promise.all(pieces.slice(i, i + 256).map((p) => keyOf(p)));
    got.forEach((k, j) => { out[i + j] = k; });
  }
  return out;
}

/** A snapshot taken, ready for its table: its JSON, its small arrays, its large ones, its memories kept, each by "<pid> <hash>". */
export interface Parts { json: string; blobs: Uint8Array[]; bigs: Uint8Array[]; memories: { id: string; kept: KeptMemory }[] }

/** What a table's writing comes to: its bytes' parts (before compression), what it leaves known, the packs it wrote and their bytes. */
export interface Written { parts: Uint8Array[]; known: Known; packs: string[]; packBytes: number; dropped: boolean }

/**
 * A snapshot's table: each stored page named (by `known`, the last table of the same packs, where it has not changed),
 * what is not stored yet put in the tail, the tail written out as packs to `packs` once it passes TAIL_MOST (none:
 * everything stays in the table, which is then the whole snapshot, as `*freeze` writes it without -p).
 */
export async function writeTable(p: Parts, known: Known | null, packs: PackStore | undefined, binding?: Bound | (() => Promise<Bound | null | undefined>)): Promise<Written> {
  const session = known?.session ?? randomId();
  // Each memory's stored pages named: by the last keeping's name where the fast hash is the same and that name is still
  // stored, else by their SHA-256 (all at once).
  const stored = (k: string) => !!known && (known.where.has(k) || known.tail.has(k));
  const tables: { keys: string[] }[] = [];
  const asked: { m: number; i: number; bytes: Uint8Array }[] = [];
  for (const [m, { id, kept }] of p.memories.entries()) {
    const was = known?.memories.get(id);
    const n = kept.bytes.length / PAGE, keys = new Array<string>(n);
    const sums = kept.sums ?? new Uint32Array(0);
    for (let i = 0, page = 0; i < n; page++) {
      if (kept.kinds[page] !== STORED) continue;
      const k = was?.keys[page];
      if (k && sums.length && was!.sums[page * 2] === sums[i * 2] && was!.sums[page * 2 + 1] === sums[i * 2 + 1] && stored(k)) keys[i] = k;
      else asked.push({ m, i, bytes: kept.bytes.subarray(i * PAGE, (i + 1) * PAGE) });
      i++;
    }
    tables.push({ keys });
  }
  const named = await keysFor(asked.map((a) => a.bytes));
  asked.forEach((a, j) => { tables[a.m]!.keys[a.i] = named[j]!; });
  const bigKeys = await keysFor(p.bigs);
  // Every entry the snapshot needs, by key.
  const need = new Map<string, Uint8Array>();
  for (const [m, { kept }] of p.memories.entries()) tables[m]!.keys.forEach((k, i) => { if (!need.has(k)) need.set(k, kept.bytes.subarray(i * PAGE, (i + 1) * PAGE)); });
  p.bigs.forEach((b, i) => { if (!need.has(bigKeys[i]!)) need.set(bigKeys[i]!, b); });
  // In a pack already (kept, unless the pack is mostly dead: repacked once), in the tail, or new.
  const liveBytes = new Map<string, number>();
  for (const [k, b] of need) { const at = known?.where.get(k); if (at && packs) liveBytes.set(at, (liveBytes.get(at) ?? 0) + b.length); }
  let repacked = false;
  const keepPack = new Set<string>();
  for (const [id, live] of liveBytes) {
    if (live * 2 < known!.packs.get(id)!.size) { repacked = true; continue; }
    keepPack.add(id);
  }
  const tail = new Map<string, Uint8Array>();
  for (const [k, b] of need) { const at = known?.where.get(k); if (!(at && keepPack.has(at))) tail.set(k, b); }
  // The tail written out as packs once it passes its limit.
  const livePacks = new Map<string, { size: number }>();
  for (const id of keepPack) livePacks.set(id, known!.packs.get(id)!);
  const inPack = new Map<string, string>();
  for (const k of need.keys()) { const at = known?.where.get(k); if (at && keepPack.has(at)) inPack.set(k, at); }
  const wrote: string[] = [];
  let packBytes = 0;
  let tailSize = 0;
  for (const b of tail.values()) tailSize += b.length;
  if (packs && tailSize > TAIL_MOST) {
    let keys: string[] = [], lens: number[] = [], bytes: Uint8Array[] = [], size = 0;
    const flush = async () => {
      if (!keys.length) return;
      const id = randomId(), sealed = await packOf(keys, lens, bytes);
      await packs.write(id, sealed, session);
      wrote.push(id);
      packBytes += sealed.length;
      livePacks.set(id, { size });
      for (const k of keys) inPack.set(k, id);
      keys = []; lens = []; bytes = []; size = 0;
    };
    for (const [k, b] of tail) {
      if (size && size + b.length > PACK_MOST) await flush();
      keys.push(k); lens.push(b.length); bytes.push(b); size += b.length;
    }
    await flush();
    tail.clear();
  }
  // What the table is bound to (the ids of the parts kept with it), asked for only now, once its packs are stored: the
  // caller may learn it only after them (the Filer's files are kept meanwhile). Null: the keeping was given up.
  const bound = typeof binding === "function" ? await binding() : binding;
  if (bound === null) throw new Error("the keeping was given up");
  // The table's parts.
  const blobs = [...p.blobs];
  const ref = (b: Uint8Array) => ({ $b: blobs.push(b) - 1 });
  // (Where each entry is: 0, the tail; n, the table's nth pack.)
  const order = [...livePacks.keys()], ordinal = new Map(order.map((id, i) => [id, i + 1]));
  const inOf = (keys: string[]) => { const b = new Uint8Array(keys.length * 2), v = new DataView(b.buffer); keys.forEach((k, i) => v.setUint16(i * 2, ordinal.get(inPack.get(k) ?? "") ?? 0, true)); return b; };
  const memories = p.memories.map(({ kept }, m) => ({
    size: kept.size, kinds: ref(kept.kinds), keys: ref(keysOf(tables[m]!.keys)), in: ref(inOf(tables[m]!.keys)), sums: ref(kept.sums ? new Uint8Array(kept.sums.buffer, kept.sums.byteOffset, kept.sums.byteLength) : new Uint8Array(0)), ...(kept.program !== undefined ? { program: kept.program } : {}),
  }));
  const tailKeys = [...tail.keys()], tailLens = tailKeys.map((k) => tail.get(k)!.length);
  const tailData = new Uint8Array(tailLens.reduce((s, n) => s + n, 0));
  { let at = 0; for (const k of tailKeys) { tailData.set(tail.get(k)!, at); at += tail.get(k)!.length; } }
  const where = {
    session, ...(bound ? { keeping: bound } : {}), big: bigKeys.map((k, i) => [k, p.bigs[i]!.length, ordinal.get(inPack.get(k) ?? "") ?? 0]),
    packs: order.map((id) => ({ id, size: livePacks.get(id)!.size })),
    tail: { keys: ref(keysOf(tailKeys)), lens: ref(lensOf(tailLens)), data: ref(tailData) },
  };
  const enc = new TextEncoder();
  const main = enc.encode(p.json);
  const mem = enc.encode(JSON.stringify(memories));
  const whereText = enc.encode(JSON.stringify(where));
  const parts: Uint8Array[] = [u32(main.length), main, u32(mem.length), mem, u32(whereText.length), whereText];
  for (const b of blobs) parts.push(u32(b.length), b);
  // What the next keeping starts from.
  const next: Known = { session, packs: livePacks, where: new Map(), tail, memories: new Map(), ...(bound ? { keeping: bound } : {}) };
  for (const [k, id] of inPack) next.where.set(k, id);
  p.memories.forEach(({ id, kept }, m) => { next.memories.set(id, perPageOf(kept.kinds, tables[m]!.keys, kept.sums ?? new Uint32Array(0))); });
  const dropped = repacked || (!!known && [...known.packs.keys()].some((id) => !livePacks.has(id)));
  return { parts, known: next, packs: wrote, packBytes, dropped };
}

/** A memory's keys and fast hashes by page (from its stored pages' in order). */
export function perPageOf(kinds: Uint8Array, keys: string[], sums: Uint32Array): { keys: string[]; sums: Uint32Array } {
  const byPage = new Array<string>(kinds.length).fill(""), s = new Uint32Array(kinds.length * 2);
  for (let page = 0, i = 0; page < kinds.length; page++) {
    if (kinds[page] !== STORED) continue;
    byPage[page] = keys[i]!;
    if (sums.length) { s[page * 2] = sums[i * 2]!; s[page * 2 + 1] = sums[i * 2 + 1]!; }
    i++;
  }
  return { keys: byPage, sums: s };
}

/** A pack's bytes (unsealed). */
async function packOf(keys: string[], lens: number[], bytes: Uint8Array[]): Promise<Uint8Array> {
  const head = new TextEncoder().encode(PACK_MAGIC), body = await gzip([u32(keys.length), keysOf(keys), lensOf(lens), ...bytes]);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

/** A pack's entries, by key, each checked against its key. Throws, saying why, if it is not whole or not what it says. */
async function entriesOf(bytes: Uint8Array, id: string): Promise<Map<string, Uint8Array>> {
  const head = new TextEncoder().encode(PACK_MAGIC);
  const bad = (why: string) => new Error(`its pack ${id} ${why}`);
  if (new TextDecoder().decode(bytes.subarray(0, head.length)) !== PACK_MAGIC) throw bad("is not a pack");
  let all: Uint8Array;
  try { all = await gunzip(bytes.subarray(head.length)); } catch { throw bad("is not whole"); }
  if (all.length < 4) throw bad("is not whole");
  const n = new DataView(all.buffer, all.byteOffset, all.byteLength).getUint32(0, true);
  const keys = keysFrom(all.subarray(4, 4 + n * KEY)), lens = lensFrom(all.subarray(4 + n * KEY, 4 + n * KEY + n * 4));
  if (keys.length !== n || lens.length !== n) throw bad("is not whole");
  const out = new Map<string, Uint8Array>();
  let at = 4 + n * (KEY + 4);
  for (let i = 0; i < n; i++) {
    if (at + lens[i]! > all.length) throw bad("is not whole");
    out.set(keys[i]!, all.subarray(at, at + lens[i]!));
    at += lens[i]!;
  }
  return out;
}

/** A table read back: the snapshot's JSON with every array and memory in place (the parts `decode` parses), and what it leaves known. */
export interface ReadTable { main: string; blobs: Uint8Array[]; bigs: Uint8Array[]; memories: KeptMemory[]; keys: string[][]; known: Known; keeping: Bound | null }

type Where = { session: string; keeping?: Bound; big: [string, number, number][]; packs: { id: string; size: number }[]; tail: { keys: Uint8Array; lens: Uint8Array; data: Uint8Array } };
type Table = { size: number; kinds: Uint8Array; keys: Uint8Array; in: Uint8Array; sums: Uint8Array; program?: string };

/** A table's body (after the magic, gzipped) taken apart, without reading any pack: what it names, and what it leaves known but for its memories. */
export async function parseTable(body: Uint8Array, short: () => Error): Promise<{ main: string; blobs: Uint8Array[]; tables: Table[]; where: Where; known: Known }> {
  let all: Uint8Array;
  try { all = await gunzip(body); } catch { throw short(); }
  const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
  let at = 0;
  const piece = (): Uint8Array => {
    if (at + 4 > all.length) throw short();
    const n = view.getUint32(at, true);
    if (at + 4 + n > all.length) throw short();
    const b = all.slice(at + 4, at + 4 + n);
    at += 4 + n;
    return b;
  };
  const text = new TextDecoder();
  const main = text.decode(piece()), mem = text.decode(piece()), whereText = text.decode(piece());
  const blobs: Uint8Array[] = [];
  while (at < all.length) blobs.push(piece());
  const blob = (v: { $b: number }) => { const b = blobs[v.$b]; if (!b) throw short(); return b; };
  const revive = (_k: string, v: unknown) => (v && typeof v === "object" && "$b" in v ? blob(v as { $b: number }) : v);
  const tables = JSON.parse(mem, revive) as Table[];
  const where = JSON.parse(whereText, revive) as Where;
  const tailKeys = keysFrom(where.tail.keys), tailLens = lensFrom(where.tail.lens);
  const tail = new Map<string, Uint8Array>();
  for (let i = 0, off = 0; i < tailKeys.length; off += tailLens[i]!, i++) {
    if (off + tailLens[i]! > where.tail.data.length) throw short();
    tail.set(tailKeys[i]!, where.tail.data.subarray(off, off + tailLens[i]!));
  }
  const known: Known = { session: where.session, packs: new Map(), where: new Map(), tail, memories: new Map(), ...(where.keeping ? { keeping: where.keeping } : {}) };
  for (const p of where.packs) known.packs.set(p.id, { size: p.size });
  const place = (k: string, n: number) => { const id = where.packs[n - 1]?.id; if (n > 0 && id) known.where.set(k, id); };
  for (const t of tables) { const keys = keysFrom(t.keys), v = new DataView(t.in.buffer, t.in.byteOffset, t.in.byteLength); keys.forEach((k, i) => place(k, i * 2 + 2 <= t.in.length ? v.getUint16(i * 2, true) : 0)); }
  for (const [k, , n] of where.big) place(k, n);
  return { main, blobs, tables, where, known };
}

/** Each memory's table's keys, in the order of its stored pages. */
export const tableKeys = (t: Table): string[] => keysFrom(t.keys);
/** Each memory's table's fast hashes. */
export const tableSums = (t: Table): Uint32Array => new Uint32Array(t.sums.slice().buffer);

/**
 * A table of format 4 (its bytes after the magic, gzipped) read back, with every page it names: from the packs (each
 * read whole, from `packs`) and its tail. Every entry is checked against its name. Throws, saying why, if a pack it
 * names is missing or not whole, or the table itself is not.
 */
export async function readTable(body: Uint8Array, packs: PackStore | undefined, short: () => Error): Promise<ReadTable> {
  const { main, blobs, tables, where, known } = await parseTable(body, short);
  const entries = new Map<string, Uint8Array>(known.tail);
  if (where.packs.length && !packs) throw new Error("its pages are in packs, and no packs were given to read them from");
  // (Every pack it names read, side by side.)
  const read = await Promise.all(where.packs.map(async (p) => {
    let bytes: Uint8Array;
    try { bytes = await packs!.read(p.id, where.session); } catch (e) { throw new Error(`its pack ${p.id} could not be read (${e instanceof Error ? e.message : String(e)})`, { cause: e }); }
    return entriesOf(bytes, p.id);
  }));
  for (const got of read) for (const [k, b] of got) entries.set(k, b);
  // Each entry checked against its name as it is taken (once).
  const checked = new Set<string>();
  const take = async (k: string): Promise<Uint8Array> => {
    const b = entries.get(k);
    if (!b) throw new Error(`a page it names (${k}) is in none of its packs`);
    if (!checked.has(k)) {
      if (await keyOf(b) !== k) throw new Error(`a page it names (${k}) is not what was stored`);
      checked.add(k);
    }
    return b;
  };
  const memories: KeptMemory[] = [], allKeys: string[][] = [];
  for (const t of tables) {
    const keys = tableKeys(t);
    allKeys.push(keys);
    const bytes = new Uint8Array(keys.length * PAGE);
    const got: Uint8Array[] = [];
    for (let i = 0; i < keys.length; i += 256) got.push(...await Promise.all(keys.slice(i, i + 256).map((k) => take(k))));
    got.forEach((b, i) => { if (b.length !== PAGE) throw short(); bytes.set(b, i * PAGE); });
    memories.push({ size: t.size, kinds: t.kinds, bytes, sums: tableSums(t), ...(t.program !== undefined ? { program: t.program } : {}) });
  }
  const bigs = await Promise.all(where.big.map(async ([k, n]) => { const b = await take(k); if (b.length !== n) throw short(); return b.slice(); }));
  return { main, blobs, bigs, memories, keys: allKeys, known, keeping: where.keeping ?? null };
}

/** What a read table leaves known for the next keeping: each memory's keys and fast hashes by page, by "<pid> <hash>". */
export function knownAfter(t: ReadTable, ids: string[]): Known {
  t.memories.forEach((m, i) => { t.known.memories.set(ids[i]!, perPageOf(m.kinds, t.keys[i]!, m.sums ?? new Uint32Array(0))); });
  return t.known;
}

/**
 * Removes from `packs` every pack that none of `live` names (the ids the tables kept beside it name). The caller runs it
 * only once the new table is in its place, so a pack a table still waiting to be put in place names is never removed.
 * Returns how many were removed.
 */
export async function collect(packs: PackStore, live: Set<string>): Promise<number> {
  let n = 0;
  for (const id of await packs.list().catch(() => [] as string[])) {
    if (live.has(id) || !/^[0-9a-f]{32}$/.test(id)) continue;
    await packs.remove(id).catch(() => {});
    n++;
  }
  return n;
}
