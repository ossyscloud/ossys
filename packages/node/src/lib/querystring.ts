// node:querystring: parse and stringify of `a=1&b=2`, with Node's escaping (unreserved characters kept, the rest
// percent-encoded as UTF-8; "+" read as a space).
const UNRESERVED = /[A-Za-z0-9\-_.!~*'()]/;

export function escape(s: unknown): string {
  const str = typeof s === "string" ? s : typeof s === "number" || typeof s === "bigint" || typeof s === "boolean" ? String(s) : String(s ?? "");
  let out = "";
  for (const ch of str) out += UNRESERVED.test(ch) ? ch : Array.from(new TextEncoder().encode(ch), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  return out;
}
export function unescape(s: string, decodeSpaces?: boolean): string {
  void decodeSpaces;
  try { return decodeURIComponent(s); } catch { return unescapeBuffer(s); }
}
function unescapeBuffer(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(...new TextEncoder().encode(s[i]!));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
const value = (v: unknown) => (typeof v === "string" || typeof v === "number" && Number.isFinite(v) || typeof v === "bigint" || typeof v === "boolean" ? String(v) : "");

export function stringify(obj: unknown, sep = "&", eq = "=", options?: { encodeURIComponent?: (s: string) => string }): string {
  const enc = options?.encodeURIComponent ?? escape;
  if (obj === null || typeof obj !== "object") return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = enc(value(k) || k);
    if (Array.isArray(v)) for (const x of v) parts.push(`${key}${eq}${enc(value(x))}`);
    else parts.push(`${key}${eq}${enc(value(v))}`);
  }
  return parts.join(sep);
}
export function parse(qs: unknown, sep = "&", eq = "=", options?: { maxKeys?: number; decodeURIComponent?: (s: string) => string }): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null);
  if (typeof qs !== "string" || qs.length === 0) return out;
  const dec = options?.decodeURIComponent ?? unescape;
  const max = options?.maxKeys ?? 1000;
  let pieces = qs.split(sep);
  if (max > 0) pieces = pieces.slice(0, max);
  for (const piece of pieces) {
    if (piece === "") continue;
    const at = piece.indexOf(eq);
    const k = dec((at >= 0 ? piece.slice(0, at) : piece).replace(/\+/g, " "));
    const v = at >= 0 ? dec(piece.slice(at + eq.length).replace(/\+/g, " ")) : "";
    const had = out[k];
    if (had === undefined) out[k] = v;
    else if (Array.isArray(had)) had.push(v);
    else out[k] = [had, v];
  }
  return out;
}
export function makeQuerystring(): Record<string, unknown> {
  return { escape, unescape, unescapeBuffer, stringify, parse, encode: stringify, decode: parse };
}
