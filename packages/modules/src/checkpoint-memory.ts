// A frozen process's memory as a snapshot keeps it, and a snapshot's bytes compressed: the Checkpoint module's
// (checkpoint.ts), apart so that it can be tested on its own.
//
// Memory is kept as one byte for each 4 KiB page saying what it is, and the bytes of the pages stored:
// - ZERO: all zero;
// - PROGRAM: as the program's own data puts it at its start (`reference`, worked out from the program's bytes alone);
// - STORED: its bytes, given.
// The thaw builds the memory whole from these, in a buffer of zeros, as before: a PROGRAM page is copied from the same
// reference worked out again from the program's bytes (whose hash the snapshot checks), never left to what the new
// instance happens to hold. So what the thaw gives the personality is the memory as it was frozen, byte for byte, even
// where the reference is not what the program's start really put there: a page that matches nothing is stored. A
// digest of the reference's pages used is kept with the memory and checked at the thaw, so a reference worked out
// otherwise (another way of reading a program, a fault) refuses the thaw rather than give a page that differs.

export const PAGE = 4096;
export const ZERO = 0, PROGRAM = 1, STORED = 2;

/** A program's own data, by page: each page as its data segments leave it in memory that was all zero. */
export type Reference = Map<number, Uint8Array>;

/**
 * A memory as a snapshot keeps it. `program`: the SHA-256 of the reference's pages used, in order (absent if none is).
 * `sums` (as `keep` makes it, never written as such): each stored page's fast hash (`fastHash`), two numbers a page, by
 * which the next keeping knows the pages that have not changed without reading them twice.
 */
export interface KeptMemory { size: number; kinds: Uint8Array; bytes: Uint8Array; program?: string; sums?: Uint32Array }

/**
 * The pages a program's data segments fill, from its bytes: an active segment at a constant address (`i32.const`) where
 * instantiation puts it; a passive one (a program with threads, whose memory is shared) where its start function's
 * `memory.init` with constant operands copies it. A segment placed otherwise (a library's, or a program's built to be
 * placed anywhere, at an address chosen as it is loaded) is left out: its pages are stored. Never throws: what it cannot
 * read gives fewer pages.
 */
export function reference(program: Uint8Array): Reference {
  const pages: Reference = new Map();
  try {
    const r = new Reader(program);
    if (program.length < 8 || r.u32le(0) !== 0x6d736100) return pages;
    r.at = 8;
    let imported = 0, start = -1;
    let code: [number, number][] = [];
    const segments: Uint8Array[] = [];
    const active: [number, number][] = [];
    while (r.at < program.length) {
      const id = r.byte(), size = r.uleb(), end = r.at + size;
      if (id === 2) {
        // Imports: the functions among them come before the module's own in the index space.
        for (let n = r.uleb(); n > 0; n--) {
          for (let names = 0; names < 2; names++) { const len = r.uleb(); r.at += len; }
          const kind = r.byte();
          if (kind === 0) { imported++; r.uleb(); }
          else if (kind === 1) { r.byte(); limits(r); }
          else if (kind === 2) limits(r);
          else if (kind === 3) { r.byte(); r.byte(); }
          else if (kind === 4) { r.byte(); r.uleb(); }
          else return pages;
        }
      } else if (id === 8) start = r.uleb();
      else if (id === 10) {
        code = [];
        for (let n = r.uleb(); n > 0; n--) { const len = r.uleb(); code.push([r.at, r.at + len]); r.at += len; }
      } else if (id === 11) {
        for (let n = r.uleb(); n > 0; n--) {
          const flags = r.uleb();
          let address = -1;
          if (flags === 0 || flags === 2) {
            if (flags === 2 && r.uleb() !== 0) address = -2;
            // (Only `i32.const n` then `end`: any other offset is decided as the program is loaded.)
            if (program[r.at] === 0x41) { r.at++; const v = r.sleb() >>> 0; if (program[r.at] === 0x0b) { r.at++; if (address === -1) address = v; } else return pages; }
            else return pages;
          } else if (flags !== 1) return pages;
          const len = r.uleb();
          const bytes = program.subarray(r.at, r.at + len);
          r.at += len;
          if (address >= 0) active.push([segments.length, address]);
          segments.push(bytes);
        }
      }
      r.at = end;
    }
    const put = (bytes: Uint8Array, address: number) => {
      for (let i = 0; i < bytes.length;) {
        const p = Math.floor((address + i) / PAGE), off = (address + i) % PAGE, n = Math.min(PAGE - off, bytes.length - i);
        let page = pages.get(p);
        if (!page) pages.set(p, (page = new Uint8Array(PAGE)));
        page.set(bytes.subarray(i, i + n), off);
        i += n;
      }
    };
    for (const [s, address] of active) put(segments[s]!, address);
    // Passive segments: `i32.const dst; i32.const src; i32.const len; memory.init seg 0` in the start function.
    const body = start - imported >= 0 ? code[start - imported] : undefined;
    if (body) {
      for (let i = body[0]; i < body[1]; i++) {
        if (program[i] !== 0x41) continue;
        const m = new Reader(program);
        m.at = i + 1;
        const dst = m.sleb() >>> 0;
        if (program[m.at++] !== 0x41) continue;
        const src = m.sleb() >>> 0;
        if (program[m.at++] !== 0x41) continue;
        const len = m.sleb() >>> 0;
        if (program[m.at++] !== 0xfc || m.uleb() !== 8) continue;
        const seg = m.uleb();
        if (program[m.at] !== 0x00 || m.at >= body[1]) continue;
        const bytes = segments[seg];
        if (bytes && src + len <= bytes.length && dst + len <= 2 ** 32) put(bytes.subarray(src, src + len), dst);
      }
    }
  } catch {
    // (A program it cannot read to the end: the pages read so far are as good as any.)
  }
  return pages;
}

function limits(r: Reader): void {
  const flags = r.uleb();
  r.uleb();
  if (flags & 1) r.uleb();
}

class Reader {
  at = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; }
  byte(): number { if (this.at >= this.b.length) throw new Error("short"); return this.b[this.at++]!; }
  u32le(at: number): number { return (this.b[at]! | (this.b[at + 1]! << 8) | (this.b[at + 2]! << 16) | (this.b[at + 3]! << 24)) >>> 0; }
  uleb(): number { let v = 0, shift = 0; for (;;) { const b = this.byte(); v += (b & 0x7f) * 2 ** shift; shift += 7; if (!(b & 0x80)) return v; } }
  sleb(): number {
    let v = 0, shift = 0;
    for (;;) {
      const b = this.byte();
      v |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80) || shift >= 35) return shift < 32 && b & 0x40 ? v | (-1 << shift) : v;
    }
  }
}

const same = (a: BigUint64Array, at: number, b: BigUint64Array): boolean => {
  for (let i = 0; i < b.length; i++) if (a[at + i] !== b[i]) return false;
  return true;
};

/** A memory as kept: each page zero, the program's own (where `ref` has it, exactly), or stored. */
export async function keep(memory: ArrayBufferLike, ref: Reference | null): Promise<KeptMemory> {
  const all = new Uint8Array(memory), words = new BigUint64Array(memory, 0, memory.byteLength >>> 3);
  const count = Math.ceil(all.length / PAGE), kinds = new Uint8Array(count), stored: number[] = [], used: Uint8Array[] = [];
  const W = PAGE / 8;
  for (let p = 0; p < count; p++) {
    let zero = true;
    for (let i = p * W, end = Math.min(i + W, words.length); i < end; i++) if (words[i]) { zero = false; break; }
    if (zero) continue;
    const r = ref?.get(p);
    if (r && (p + 1) * PAGE <= all.length && same(words, p * W, new BigUint64Array(r.buffer, r.byteOffset, W))) { kinds[p] = PROGRAM; used.push(r); continue; }
    kinds[p] = STORED;
    stored.push(p);
  }
  const bytes = new Uint8Array(stored.length * PAGE);
  stored.forEach((p, i) => bytes.set(all.subarray(p * PAGE, (p + 1) * PAGE), i * PAGE));
  // (Each stored page's fast hash, from the copy: a page of a memory that goes on changing is hashed as it was kept.)
  const sums = new Uint32Array(stored.length * 2), copy = new Uint32Array(bytes.buffer, 0, bytes.length >>> 2);
  for (let i = 0; i < stored.length; i++) fastHash(copy, i * (PAGE >>> 2), sums, i * 2);
  return { size: all.length, kinds, bytes, sums, ...(used.length ? { program: await digest(used) } : {}) };
}

/**
 * A 64-bit hash of one page (`words` from `at`, a page's worth), into `out` at `o` and `o + 1`: two lanes of 32 bits,
 * each a multiply-and-rotate over every word with its own constants (as xxHash's and MurmurHash's mixing are). For
 * knowing a page unchanged since the last keeping only, never as the name a page is stored by (that is its SHA-256):
 * two different contents of the same page of the same process that hashed alike would keep the older, which can only
 * give that program its own stale page back.
 */
export function fastHash(words: Uint32Array, at: number, out: Uint32Array, o: number): void {
  let a = 0x9e3779b1 | 0, b = 0x85ebca77 | 0;
  for (let i = at, end = at + (PAGE >>> 2); i < end; i++) {
    const w = words[i]! | 0;
    a = Math.imul((a ^ w) << 13 | (a ^ w) >>> 19, 0x9e3779b1) + 0x7f4a7c15 | 0;
    b = Math.imul((b + w) << 17 | (b + w) >>> 15, 0xc2b2ae3d) ^ (i - at) | 0;
  }
  a = Math.imul(a ^ (a >>> 15), 0x85ebca77); a ^= a >>> 13;
  b = Math.imul(b ^ (b >>> 16), 0x27d4eb2f); b ^= b >>> 15;
  out[o] = a >>> 0;
  out[o + 1] = b >>> 0;
}

/** Why a kept memory cannot be made again with `ref` (its program's pages are not those it was kept against), or "". */
export async function unmatched(m: KeptMemory, ref: Reference | null): Promise<string> {
  if (m.program === undefined) return "";
  const used: Uint8Array[] = [];
  for (let p = 0; p < m.kinds.length; p++) {
    if (m.kinds[p] !== PROGRAM) continue;
    const r = ref?.get(p);
    if (!r) return "its program's own data is not what it was kept against";
    used.push(r);
  }
  return (await digest(used)) === m.program ? "" : "its program's own data is not what it was kept against";
}

/** The memory made whole again (after `unmatched` has said ""). */
export function whole(m: KeptMemory, ref: Reference | null): ArrayBuffer {
  const all = new Uint8Array(m.size);
  let i = 0;
  for (let p = 0; p < m.kinds.length; p++) {
    const kind = m.kinds[p];
    if (kind === STORED) all.set(m.bytes.subarray(i * PAGE, ++i * PAGE), p * PAGE);
    else if (kind === PROGRAM) all.set(ref!.get(p)!.subarray(0, Math.min(PAGE, m.size - p * PAGE)), p * PAGE);
  }
  return all.buffer;
}

async function digest(pages: Uint8Array[]): Promise<string> {
  const all = new Uint8Array(pages.length * PAGE);
  pages.forEach((p, i) => all.set(p, i * PAGE));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- Compression ------------------------------------------------------------------------------------------------
// Gzip by the platform's own CompressionStream (the browser's, and Node's), fed a piece at a time, with a turn of the
// event loop between pieces, so that the kernel's worker, where the Checkpoint module runs, answers calls meanwhile
// rather than waiting for the whole of it.

/** How much is compressed or expanded between turns of the event loop: a few milliseconds' work. */
const STEP = 1 << 16;

/** A turn of the event loop: a task, not a microtask, so that the worker's messages and timers are seen to. */
const breathe = (): Promise<void> => new Promise((resolve) => {
  const g = globalThis as { setImmediate?: (f: () => void) => void };
  if (g.setImmediate) { g.setImmediate(resolve); return; }
  const c = new MessageChannel();
  c.port1.onmessage = () => { c.port1.close(); resolve(); };
  c.port2.postMessage(null);
});

/** `parts`, one after another, gzipped. */
export function gzip(parts: Uint8Array[]): Promise<Uint8Array> {
  if (typeof CompressionStream !== "function") return Promise.reject(new Error("this browser cannot compress (CompressionStream)"));
  return through(new CompressionStream("gzip"), parts);
}

/** Gzipped bytes expanded. Throws if they are not whole. */
export function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") return Promise.reject(new Error("this browser cannot expand (DecompressionStream)"));
  return through(new DecompressionStream("gzip"), [bytes]);
}

async function through(stream: CompressionStream | DecompressionStream, parts: Uint8Array[]): Promise<Uint8Array> {
  const writer = stream.writable.getWriter(), reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
      total += value.length;
    }
  })();
  const writing = (async () => {
    for (const part of parts) {
      for (let at = 0; at < part.length; at += STEP) {
        // (A view of a shared buffer is copied: the streams take only plain ones.)
        const piece = part.subarray(at, at + STEP);
        await writer.write(piece.buffer instanceof ArrayBuffer ? piece as Uint8Array<ArrayBuffer> : piece.slice());
        await breathe();
      }
    }
    await writer.close();
  })();
  await Promise.all([writing, reading]);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** How much of a part one digest takes: a piece of work short enough that the worker answers calls between. */
const DIGEST_STEP = 1 << 20;

/**
 * A SHA-256 of `parts`, taken piece by piece with a turn of the event loop between: the digest of each part's length
 * and of the digests of its pieces in turn, so the same parts always give the same answer.
 */
export async function digestOf(parts: Uint8Array[]): Promise<string> {
  const list: Uint8Array[] = [];
  for (const part of parts) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, part.length, true);
    list.push(n);
    for (let at = 0; at < part.length || at === 0; at += DIGEST_STEP) {
      const piece = part.subarray(at, at + DIGEST_STEP);
      list.push(new Uint8Array(await crypto.subtle.digest("SHA-256", piece.buffer instanceof ArrayBuffer ? piece as Uint8Array<ArrayBuffer> : piece.slice())));
      await breathe();
    }
  }
  const all = new Uint8Array(list.reduce((s, b) => s + b.length, 0));
  let at = 0;
  for (const b of list) { all.set(b, at); at += b.length; }
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
