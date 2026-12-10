// node:string_decoder: decodes Buffers to strings across chunk boundaries (a character split between two writes is
// kept until the rest of it comes).
import { decodeText, normEncoding } from "./buffer.ts";
import { nodeError } from "../errors.ts";

export class StringDecoder {
  readonly encoding: string;
  #rest = new Uint8Array(0);
  #utf8: TextDecoder | null = null;
  constructor(encoding?: string) {
    const e = normEncoding(encoding);
    if (!e) throw nodeError("ERR_UNKNOWN_ENCODING", `Unknown encoding: ${encoding}`, TypeError);
    this.encoding = e;
    if (e === "utf8") this.#utf8 = new TextDecoder("utf-8");
  }
  write(buf: Uint8Array | string): string {
    if (typeof buf === "string") return buf;
    if (this.#utf8) return this.#utf8.decode(buf, { stream: true });
    const all = this.#rest.length ? concat(this.#rest, buf) : buf;
    const unit = this.encoding === "utf16le" ? 2 : this.encoding === "base64" || this.encoding === "base64url" ? 3 : 1;
    let keep = all.length % unit;
    // A UTF-16 high surrogate at the end waits for its partner.
    if (unit === 2 && keep === 0 && all.length >= 2) {
      const last = all[all.length - 2]! | (all[all.length - 1]! << 8);
      if (last >= 0xd800 && last <= 0xdbff) keep = 2;
    }
    this.#rest = all.slice(all.length - keep);
    return decodeText(all.subarray(0, all.length - keep), this.encoding);
  }
  end(buf?: Uint8Array): string {
    let out = buf ? this.write(buf) : "";
    if (this.#utf8) { out += this.#utf8.decode(); return out; }
    if (this.#rest.length) { out += decodeText(this.#rest, this.encoding); this.#rest = new Uint8Array(0); }
    return out;
  }
  text(buf: Uint8Array, offset: number): string { return this.write(buf.subarray(offset)); }
  get lastNeed(): number { return 0; }
  get lastTotal(): number { return 0; }
}
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
