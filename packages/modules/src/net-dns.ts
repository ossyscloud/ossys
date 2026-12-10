// DNS messages, as musl's resolver sends them to the address in /etc/resolv.conf: the Net
// module reads the question and writes the answer itself (RFC 1035, section 4).

export const TYPE = { A: 1, AAAA: 28 } as const;
export const RCODE = { OK: 0, FORMAT: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4 } as const;

export interface Question { id: number; flags: number; name: string; type: number; klass: number; /** The question section as it came. */ raw: Uint8Array }

/** Reads a query with one question. Null if it is not one. */
export function parseQuery(msg: Uint8Array): Question | null {
  if (msg.length < 12) return null;
  const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const flags = v.getUint16(2);
  if (flags & 0x8000 || v.getUint16(4) !== 1) return null; // a response, or not one question
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    const len = msg[at];
    if (len === undefined || len & 0xc0) return null; // (a query does not compress its name)
    at++;
    if (len === 0) break;
    if (at + len > msg.length) return null;
    labels.push(new TextDecoder().decode(msg.subarray(at, at + len)));
    at += len;
  }
  if (at + 4 > msg.length) return null;
  return { id: v.getUint16(0), flags, name: labels.join("."), type: v.getUint16(at), klass: v.getUint16(at + 2), raw: msg.slice(12, at + 4) };
}

/** An answer to `q`: `rcode`, and (for OK) these addresses, those of the type asked for. */
export function buildAnswer(q: Question, rcode: number, addresses: Uint8Array[] = [], ttl = 60): Uint8Array {
  const want = q.type === TYPE.A ? 4 : q.type === TYPE.AAAA ? 16 : -1;
  const answers = rcode === RCODE.OK ? addresses.filter((a) => a.length === want).slice(0, 16) : [];
  const out = new Uint8Array(12 + q.raw.length + answers.reduce((n, a) => n + 12 + a.length, 0));
  const v = new DataView(out.buffer);
  v.setUint16(0, q.id);
  // A response (QR), the query's opcode and RD, recursion available (RA), the code.
  v.setUint16(2, 0x8000 | (q.flags & 0x7900) | 0x0080 | rcode);
  v.setUint16(4, 1);
  v.setUint16(6, answers.length);
  out.set(q.raw, 12);
  let at = 12 + q.raw.length;
  for (const a of answers) {
    v.setUint16(at, 0xc00c); // the name: a pointer to the question's
    v.setUint16(at + 2, q.type);
    v.setUint16(at + 4, 1); // IN
    v.setUint32(at + 6, ttl);
    v.setUint16(at + 10, a.length);
    out.set(a, at + 12);
    at += 12 + a.length;
  }
  return out;
}

/** A query (for tests, and for asking DNS over HTTPS in wire form should that be wanted). */
export function buildQuery(id: number, name: string, type: number): Uint8Array {
  const parts = name.replace(/\.$/, "").split(".").filter(Boolean).map((l) => new TextEncoder().encode(l));
  const out = new Uint8Array(12 + parts.reduce((n, p) => n + 1 + p.length, 0) + 5);
  const v = new DataView(out.buffer);
  v.setUint16(0, id);
  v.setUint16(2, 0x0100); // RD
  v.setUint16(4, 1);
  let at = 12;
  for (const p of parts) { out[at++] = p.length; out.set(p, at); at += p.length; }
  out[at++] = 0;
  v.setUint16(at, type);
  v.setUint16(at + 2, 1);
  return out;
}
