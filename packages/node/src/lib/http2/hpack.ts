// HPACK (RFC 7541), header compression for node:http2: the static table, a dynamic table each way, integers
// and strings with their prefixes, and the Huffman code (canonical: kept as each symbol's code length, the codes made
// from them at first use). The encoder indexes what it sends unless told a header is sensitive, and Huffman-codes a
// string when that is shorter.

const STATIC_TEXT = ":authority \n:method GET\n:method POST\n:path /\n:path /index.html\n:scheme http\n:scheme https\n:status 200\n:status 204\n:status 206\n:status 304\n:status 400\n:status 404\n:status 500\naccept-charset \naccept-encoding gzip, deflate\naccept-language \naccept-ranges \naccept \naccess-control-allow-origin \nage \nallow \nauthorization \ncache-control \ncontent-disposition \ncontent-encoding \ncontent-language \ncontent-length \ncontent-location \ncontent-range \ncontent-type \ncookie \ndate \netag \nexpect \nexpires \nfrom \nhost \nif-match \nif-modified-since \nif-none-match \nif-range \nif-unmodified-since \nlast-modified \nlink \nlocation \nmax-forwards \nproxy-authenticate \nproxy-authorization \nrange \nreferer \nrefresh \nretry-after \nserver \nset-cookie \nstrict-transport-security \ntransfer-encoding \nuser-agent \nvary \nvia \nwww-authenticate ";
/** The code length of each of the 257 symbols (256 is EOS), as characters from "0". */
const LENGTHS = "=GLLLLLLLHNLLNLLLLLLLLNLLLLLLLLL6::<=68;::8;8666555666666678?6<:=67777777777777777777777878=C=>6?56565666577666567655677777?;>=LDFDDFFFGFGGGGGHGHHFGHGGGGEFGFGGHFEDFFGGEGFFHEFGGEEFEGFGGDFFFGFFGJJDCFGFIJJJKKJHICEJKKJKHEEJJLKKKDHDEFEEGFFIIHHJGJKJJKKKKKLKKKKKJN";

export type Header = [name: string, value: string];
export class HpackError extends Error {}

let staticTable: Header[] | null = null;
let staticIndex: Map<string, number> | null = null;
function table(): Header[] {
  if (!staticTable) {
    staticTable = STATIC_TEXT.split("\n").map((l) => { const i = l.indexOf(" "); return [l.slice(0, i), l.slice(i + 1)] as Header; });
    staticIndex = new Map();
    staticTable.forEach(([n, v], i) => { if (!staticIndex!.has(`${n}\0${v}`)) staticIndex!.set(`${n}\0${v}`, i + 1); if (!staticIndex!.has(n)) staticIndex!.set(n, i + 1); });
  }
  return staticTable;
}

// ---- Huffman ----
let codes: Uint32Array | null = null;
let lens: Uint8Array | null = null;
/** The decoding tree as a flat array: node*2 + bit gives the child; a negative entry is -(symbol+1). */
let tree: Int32Array | null = null;
function huffman(): void {
  if (codes) return;
  lens = Uint8Array.from(LENGTHS, (c) => c.charCodeAt(0) - 48);
  codes = new Uint32Array(257);
  const order = [...Array(257).keys()].sort((a, b) => lens![a]! - lens![b]! || a - b);
  let code = 0, prev = lens[order[0]!]!;
  order.forEach((s, k) => { const l = lens![s]!; if (k) code = (code + 1) * 2 ** (l - prev); prev = l; codes![s] = code; });
  const t: number[] = [0, 0];
  for (let s = 0; s < 257; s++) {
    let node = 0;
    for (let b = lens[s]! - 1; b >= 0; b--) {
      const bit = Math.floor(codes[s]! / 2 ** b) & 1;
      if (b === 0) { t[node * 2 + bit] = -(s + 1); break; }
      if (!t[node * 2 + bit]) { t[node * 2 + bit] = t.length / 2; t.push(0, 0); }
      node = t[node * 2 + bit]!;
    }
  }
  tree = Int32Array.from(t);
}
function huffLength(bytes: Uint8Array): number { huffman(); let n = 0; for (const b of bytes) n += lens![b]!; return Math.ceil(n / 8); }
function huffEncode(bytes: Uint8Array): Uint8Array {
  huffman();
  const out = new Uint8Array(huffLength(bytes));
  let acc = 0, bits = 0, o = 0;
  for (const b of bytes) {
    let l = lens![b]!; const c = codes![b]!;
    while (l > 0) {
      const take = Math.min(l, 8 - bits);
      acc = (acc << take) | (Math.floor(c / 2 ** (l - take)) & ((1 << take) - 1));
      bits += take; l -= take;
      if (bits === 8) { out[o++] = acc; acc = 0; bits = 0; }
    }
  }
  if (bits) out[o] = (acc << (8 - bits)) | ((1 << (8 - bits)) - 1);
  return out;
}
function huffDecode(bytes: Uint8Array): string {
  huffman();
  let s = "", node = 0, depth = 0, ones = true;
  for (const byte of bytes) {
    for (let b = 7; b >= 0; b--) {
      const bit = (byte >> b) & 1;
      const next = tree![node * 2 + bit]!;
      depth++; ones &&= bit === 1;
      if (next < 0) {
        if (next === -257) throw new HpackError("EOS in a Huffman string");
        s += String.fromCharCode(-next - 1); node = 0; depth = 0; ones = true;
      } else if (next === 0) throw new HpackError("bad Huffman code");
      else node = next;
    }
  }
  if (depth > 7 || !ones) throw new HpackError("bad Huffman padding");
  return s;
}

// ---- integers and strings ----
const latin1 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
/** Header text one byte a character, as Node's http keeps it. */
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function putInt(out: number[], first: number, prefix: number, n: number): void {
  const max = (1 << prefix) - 1;
  if (n < max) { out.push(first | n); return; }
  out.push(first | max); n -= max;
  while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
}
function putString(out: number[], s: string): void {
  const raw = bytesOf(s);
  if (huffLength(raw) < raw.length) { const h = huffEncode(raw); putInt(out, 0x80, 7, h.length); for (const b of h) out.push(b); }
  else { putInt(out, 0, 7, raw.length); for (const b of raw) out.push(b); }
}

class Dynamic {
  entries: Header[] = [];
  size = 0;
  max: number;
  constructor(max: number) { this.max = max; }
  add(h: Header): void {
    const n = h[0].length + h[1].length + 32;
    this.entries.unshift(h); this.size += n;
    this.evict();
  }
  resize(max: number): void { this.max = max; this.evict(); }
  evict(): void { while (this.size > this.max && this.entries.length) { const [n, v] = this.entries.pop()!; this.size -= n.length + v.length + 32; } }
}

export class HpackEncoder {
  readonly #dyn = new Dynamic(4096);
  #pendingSize: number | null = null;
  /** The peer's SETTINGS_HEADER_TABLE_SIZE: the table is made no larger, and the change said at the next block. */
  setMaxSize(n: number): void { const m = Math.min(n, 4096); if (m !== this.#dyn.max) { this.#dyn.resize(m); this.#pendingSize = m; } }
  encode(headers: Header[], sensitive: Set<string> = new Set()): Uint8Array {
    table();
    const out: number[] = [];
    if (this.#pendingSize !== null) { putInt(out, 0x20, 5, this.#pendingSize); this.#pendingSize = null; }
    for (const [name, value] of headers) {
      const key = `${name}\0${value}`;
      const never = sensitive.has(name) || name === "authorization" || (name === "cookie" && value.length < 20);
      let full = staticIndex!.get(key);
      let nameAt = staticIndex!.get(name);
      if (!full || !nameAt) this.#dyn.entries.forEach(([n, v], i) => { if (n === name) { if (!full && v === value) full = 62 + i; if (!nameAt) nameAt = 62 + i; } });
      if (full && !never) { putInt(out, 0x80, 7, full); continue; }
      if (never) putInt(out, 0x10, 4, nameAt ?? 0);
      else putInt(out, 0x40, 6, nameAt ?? 0);
      if (!nameAt) putString(out, name);
      putString(out, value);
      if (!never) this.#dyn.add([name, value]);
    }
    return Uint8Array.from(out);
  }
}

export class HpackDecoder {
  readonly #dyn = new Dynamic(4096);
  /** The largest our SETTINGS allow the peer to make the table. */
  limit = 4096;
  decode(b: Uint8Array): Header[] {
    const t = table();
    const out: Header[] = [];
    let p = 0;
    const int = (prefix: number): number => {
      if (p >= b.length) throw new HpackError("truncated");
      const max = (1 << prefix) - 1;
      let n = b[p++]! & max;
      if (n < max) return n;
      let m = 1;
      for (;;) {
        if (p >= b.length) throw new HpackError("truncated integer");
        const c = b[p++]!;
        n += (c & 127) * m; m *= 128;
        if (!(c & 128)) break;
        if (m > 2 ** 28) throw new HpackError("integer too large");
      }
      return n;
    };
    const str = (): string => {
      const huff = (b[p]! & 0x80) !== 0;
      const n = int(7);
      if (p + n > b.length) throw new HpackError("truncated string");
      const raw = b.subarray(p, p + n); p += n;
      return huff ? huffDecode(raw) : latin1(raw);
    };
    const at = (i: number): Header => {
      if (i >= 1 && i <= 61) return t[i - 1]!;
      const d = this.#dyn.entries[i - 62];
      if (!d) throw new HpackError(`no header at index ${i}`);
      return d;
    };
    while (p < b.length) {
      const c = b[p]!;
      if (c & 0x80) { const i = int(7); if (!i) throw new HpackError("index 0"); out.push(at(i)); }
      else if ((c & 0xe0) === 0x20) { const n = int(5); if (n > this.limit) throw new HpackError("table size over the limit"); this.#dyn.resize(n); }
      else {
        const incremental = (c & 0xc0) === 0x40;
        const i = int(incremental ? 6 : 4);
        const name = i ? at(i)[0] : str();
        const h: Header = [name, str()];
        if (incremental) this.#dyn.add(h);
        out.push(h);
      }
    }
    return out;
  }
}
