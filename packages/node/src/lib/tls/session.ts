// TLS sessions for resumption, shared by the client (engine.ts) and the server (server.ts).
//
// A session is what a later handshake needs to skip the certificate and the key agreement's authentication: for TLS 1.3
// a resumption PSK (RFC 8446 4.6.1) with the ticket that names it, for TLS 1.2 the master secret with a ticket (RFC
// 5077) or a session id. One encoding serves three uses: the client's session as a program sees it (`getSession()`,
// the 'session' event, `tls.connect({ session })`: plain bytes holding the secret, as Node's own ASN.1 is), the plain
// text of a server's ticket, and what a server gives its 'newSession' listeners for a TLS 1.2 session id.
//
// A server's tickets are sealed with ChaCha20-Poly1305 (constant time) under a key made from its 48 ticket-key bytes,
// the first 16 of which name the key. A ticket made under other keys, altered, expired or unreadable opens to null, and
// the server then makes a full handshake.
import { Hmac } from "../crypto/hash.ts";
import { randomBytes } from "../crypto/pk.ts";
import { chachaOpen, chachaSeal } from "./chacha.ts";

export interface Session {
  /** 0x0304 or 0x0303. */
  version: number;
  /** The suite's id (TLS 1.3: any suite of the same hash may resume it). */
  suite: number;
  /** When it was made (ms since 1970), and for how long it may be resumed (s). */
  created: number;
  lifetime: number;
  /** TLS 1.3: the resumption PSK; TLS 1.2: the master secret. */
  secret: Uint8Array;
  /** TLS 1.2: whether the extended master secret was used. */
  ems: boolean;
  /** TLS 1.3: the ticket's age_add. */
  ageAdd: number;
  /** The ticket to present (a client's; empty if none). */
  ticket: Uint8Array;
  /** TLS 1.2: the session id (empty if none). */
  sid: Uint8Array;
  servername: string;
  alpn: string;
  /** The peer's chain (DER, the leaf first), so that a resumed connection still has it. */
  peer: Uint8Array[];
}

const MAGIC = [0x4f, 0x53, 0x54, 0x53, 1]; // "OSTS", version 1
const te = new TextEncoder(), td = new TextDecoder();

export function encodeSession(s: Session): Uint8Array {
  const parts: number[] = [...MAGIC];
  const n = (v: number, bytes: number) => { for (let i = bytes - 1; i >= 0; i--) parts.push(Math.floor(v / 2 ** (8 * i)) & 255); };
  const b = (v: Uint8Array, len: number) => { n(v.length, len); for (const x of v) parts.push(x); };
  n(s.version, 2); n(s.suite, 2); n(s.created, 8); n(s.lifetime, 4); b(s.secret, 1); parts.push(s.ems ? 1 : 0); n(s.ageAdd >>> 0, 4);
  b(s.ticket, 2); b(s.sid, 1); b(te.encode(s.servername), 2); b(te.encode(s.alpn), 1);
  n(s.peer.length, 1);
  for (const c of s.peer) b(c, 3);
  return Uint8Array.from(parts);
}

export function decodeSession(bytes: Uint8Array | null | undefined): Session | null {
  if (!bytes || bytes.length < MAGIC.length || MAGIC.some((m, i) => bytes[i] !== m)) return null;
  let o = MAGIC.length;
  const n = (len: number): number => { if (o + len > bytes.length) throw new RangeError(); let v = 0; for (let i = 0; i < len; i++) v = v * 256 + bytes[o++]!; return v; };
  const b = (len: number): Uint8Array => { const k = n(len); if (o + k > bytes.length) throw new RangeError(); const v = bytes.slice(o, o + k); o += k; return v; };
  try {
    const s: Session = {
      version: n(2), suite: n(2), created: n(8), lifetime: n(4), secret: b(1), ems: n(1) === 1, ageAdd: n(4),
      ticket: b(2), sid: b(1), servername: td.decode(b(2)), alpn: td.decode(b(1)), peer: [],
    };
    for (let k = n(1); k > 0; k--) s.peer.push(b(3));
    if (o !== bytes.length || (s.version !== 0x0304 && s.version !== 0x0303)) return null;
    return s;
  } catch { return null; }
}

/** Whether a session may still be resumed at `now`. */
export const alive = (s: Session, now = Date.now()): boolean => now >= s.created && now - s.created < s.lifetime * 1000;

/** A server's ticket keys: 48 bytes (16 name the key, 32 make it), new at random unless given. */
export class TicketKeys {
  readonly #keys: Uint8Array;
  readonly #name: Uint8Array;
  readonly #key: Uint8Array;
  constructor(keys?: Uint8Array) {
    this.#keys = keys ? Uint8Array.from(keys) : randomBytes(48);
    this.#name = this.#keys.slice(0, 16);
    const h = Hmac.make("sha256", this.#keys.subarray(16))!;
    h.update(te.encode("OSSys TLS ticket key"));
    this.#key = h.digest();
  }
  /** The 48 bytes (a copy). */
  get bytes(): Uint8Array { return this.#keys.slice(); }
  seal(plain: Uint8Array): Uint8Array {
    const nonce = randomBytes(12);
    const sealed = chachaSeal(this.#key, nonce, plain, this.#name);
    const out = new Uint8Array(16 + 12 + sealed.length);
    out.set(this.#name); out.set(nonce, 16); out.set(sealed, 28);
    return out;
  }
  /** The session a ticket holds, or null if it is not one of ours, has been altered or has expired. */
  open(ticket: Uint8Array, now = Date.now()): Session | null {
    if (ticket.length < 16 + 12 + 16) return null;
    let d = 0;
    for (let i = 0; i < 16; i++) d |= ticket[i]! ^ this.#name[i]!;
    if (d) return null;
    const plain = chachaOpen(this.#key, ticket.subarray(16, 28), ticket.subarray(28), this.#name);
    const s = decodeSession(plain);
    return s && alive(s, now) ? s : null;
  }
}
