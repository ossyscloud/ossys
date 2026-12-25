// An S3-compatible bucket as the user's storage (Backblaze B2, Cloudflare R2, Amazon S3, Wasabi, Hetzner, Scaleway,
// iDrive e2, MinIO...): the S3 REST API as a CloudProvider, called straight from the browser (no server of OSSys's in
// between, nor the relay), each request signed here with AWS Signature Version 4 (WebCrypto's HMAC-SHA256).
//
// Not in the barrel (index.ts): CloudFS imports this file only when a bucket is wanted (`@ossys/abi/s3`), so nothing of
// it is fetched for a /home kept anywhere else.
//
// The bucket's keys under the prefix chosen are the files: "/a/b.txt" is `<prefix>a/b.txt`. A directory is a zero-length
// marker object `<prefix>a/`, so that an empty one exists; a bucket whose keys only imply their directories (made by
// another tool) is read the same. A file's revision, and its content hash for the browser's copy, is its ETag (an MD5 for
// a plain upload, an opaque tag for a multipart one or under SSE-KMS: either way it changes with the contents). Nothing
// else is kept: modes stay for the session, as with Dropbox; a file's time is the time it was saved (the object's
// LastModified); links are refused. Keys that differ only in case show as one name (the tree's names are not case
// sensitive, as Dropbox's are not), and keys with an empty, "." or ".." part are passed over.
//
// S3 has no list of changes and nothing to wait on: CloudFS lists a directory (with a delimiter) when it is used and its
// last look is older than S3_FRESH_MS (`listDir`), never on a timer. Writes are conditional where the bucket allows it
// (If-Match / If-None-Match on PutObject and CompleteMultipartUpload; Test finds out, as `conditional`); where it does
// not, the object's ETag is asked for (HeadObject) just before the write, and a change made elsewhere in the moment
// between can be overwritten. A rename is CopyObject then a delete; a directory's, each object copied (a few at once),
// then all the old ones deleted, so an interruption leaves both names, never neither.
import { CloudError, type CloudEntry, type CloudPage, type CloudProvider, type CloudSpace, type CloudWriteMode, type Fetch } from "./cloud-provider.ts";

/** What connecting a bucket needs: the endpoint (`https://host`), region, bucket, a prefix inside it, the addressing, the key. */
export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  /** A folder inside the bucket ("" the whole bucket; written without slashes at either end). */
  prefix: string;
  /** `path`: https://host/bucket/key; `virtual`: https://bucket.host/key. */
  style: "path" | "virtual";
  keyId: string;
  secret: string;
  /** Whether the bucket honours both If-Match and If-None-Match on writes (what Test found before it told them apart). */
  conditional?: boolean;
  /** Whether it honours If-Match (an update on the revision it was made from) and If-None-Match: * (a new file), each as Test found (absent: tried, and given up if refused). */
  ifMatch?: boolean;
  ifNoneMatch?: boolean;
  /** The preset chosen in Configure (b2, r2, aws, wasabi, hetzner, scaleway, other): only for what is said. */
  preset?: string;
}

/**
 * The settings from their JSON (the page hands them to CloudFS as a token), or why not. `refused`: origins that may not
 * be the endpoint (the site's own and its sandbox's: a bucket's requests are never sent there).
 */
export function parseS3Settings(text: string, refused: readonly string[] = []): S3Settings | string {
  let o: Record<string, unknown>;
  try { o = JSON.parse(text) as Record<string, unknown>; } catch { return "the bucket's settings are not readable"; }
  const str = (k: string) => typeof o[k] === "string" ? (o[k] as string).trim() : "";
  const endpoint = str("endpoint").replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(endpoint); } catch { return "the endpoint is an address such as https://s3.example.com"; }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname))) return "the endpoint begins with https://";
  if (url.pathname !== "/" || url.search || url.username) return "the endpoint is a host alone, such as https://s3.example.com";
  if (refused.includes(url.origin)) return "the endpoint is a storage provider's address, not this site's own";
  const bucket = str("bucket"), region = str("region") || "us-east-1", keyId = str("keyId"), secret = typeof o.secret === "string" ? o.secret : "";
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return "the bucket's name (3 to 63 small letters, digits, dots and dashes)";
  if (!/^[\w-]+$/.test(region)) return "the region, such as us-east-1 or auto";
  if (!keyId || /\s/.test(keyId)) return "the access key id";
  if (!secret) return "the secret key";
  const prefix = str("prefix").split("/").filter((p) => p && p !== "." && p !== "..").join("/");
  // (Plain names only: the page names the folder in its question before /home moves there, which must not read as anything else.)
  if (!/^[A-Za-z0-9._+%~/-]{0,256}$/.test(prefix)) return "the folder in the bucket (at most 256 letters, digits and . _ - + % ~, with / between folders, and no spaces)";
  const style = o.style === "virtual" ? "virtual" : "path";
  const flag = (k: string) => typeof o[k] === "boolean" ? { [k]: o[k] as boolean } : {};
  return { endpoint: url.origin, region, bucket, prefix, style, keyId, secret, ...flag("conditional"), ...flag("ifMatch"), ...flag("ifNoneMatch"), ...(str("preset") ? { preset: str("preset") } : {}) };
}

// --- Signature Version 4 ---------------------------------------------------------------------------------------

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (data: Uint8Array | string) => hex(await crypto.subtle.digest("SHA-256", (typeof data === "string" ? enc.encode(data) : data) as Uint8Array<ArrayBuffer>));
async function hmac(key: Uint8Array | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
/** RFC 3986 encoding, as SigV4 wants it: everything but A-Z a-z 0-9 - . _ ~ (and "/" kept where `slash`). */
export function uriEncode(s: string, slash = false): string {
  let out = "";
  for (const b of enc.encode(s)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-._~]/.test(c) || (slash && c === "/") ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
/** "20130524T000000Z". */
export const amzDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

export interface SignInput {
  method: string;
  /** The host as sent (with a port if one is given). */
  host: string;
  /** The path, already encoded (each part by uriEncode). */
  path: string;
  query: [string, string][];
  /** Headers to sign and send, besides host, x-amz-date and x-amz-content-sha256. */
  headers: Record<string, string>;
  /** The payload's SHA-256, hex (or "UNSIGNED-PAYLOAD"). */
  payloadHash: string;
  region: string;
  service: string;
  keyId: string;
  secret: string;
  /** The time, ms since 1970. */
  now: number;
  /** Leaves x-amz-content-sha256 out (the generic test suite's requests have none; S3's always do). */
  noContentHeader?: boolean;
}

/** The canonical query string: each name and value encoded, sorted by name then value. */
export const canonicalQuery = (q: [string, string][]) => q.map(([k, v]) => [uriEncode(k), uriEncode(v)]).sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : a[1]! > b[1]! ? 1 : 0).map(([k, v]) => `${k}=${v}`).join("&");

/** The headers a request is sent with, Authorization among them. Neither the secret nor the signature is ever logged. */
export async function signV4(r: SignInput): Promise<Record<string, string>> {
  const date = amzDate(r.now), day = date.slice(0, 8);
  const all: Record<string, string> = { host: r.host, "x-amz-date": date, ...(r.noContentHeader ? {} : { "x-amz-content-sha256": r.payloadHash }) };
  for (const [k, v] of Object.entries(r.headers)) all[k.toLowerCase()] = v;
  const names = Object.keys(all).sort();
  const canonical = [r.method, r.path, canonicalQuery(r.query), names.map((n) => `${n}:${all[n]!.trim().replace(/\s+/g, " ")}\n`).join(""), names.join(";"), r.payloadHash].join("\n");
  const scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", date, scope, await sha256Hex(canonical)].join("\n");
  let key: ArrayBuffer = await hmac(enc.encode(`AWS4${r.secret}`), day);
  for (const part of [r.region, r.service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  const out: Record<string, string> = {};
  for (const n of names) if (n !== "host") out[n] = all[n]!;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${r.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return out;
}

// --- MD5 (DeleteObjects asks for Content-MD5; WebCrypto has none) ------------------------------------------------

const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
/** MD5 of the bytes (RFC 1321). */
export function md5(data: Uint8Array): Uint8Array {
  const n = data.length, padded = new Uint8Array(((n + 8) >> 6) * 64 + 64);
  padded.set(data);
  padded[n] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, (n * 8) >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(n / 0x20000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < padded.length; off += 64) {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; } else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; } else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; } else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const t = d;
      d = c;
      c = b;
      const x = (a + f + MD5_K[i]! + dv.getUint32(off + g * 4, true)) >>> 0, s = MD5_S[(i >> 4) * 4 + (i % 4)]!;
      b = (b + ((x << s) | (x >>> (32 - s)))) >>> 0;
      a = t;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16), ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((w, i) => ov.setUint32(i * 4, w, true));
  return out;
}
const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

// --- XML, the little S3 answers with (no DOMParser in a worker) --------------------------------------------------

// (A numeric reference beyond Unicode, or to a surrogate, is U+FFFD rather than a RangeError that would fail a whole listing.)
const codePoint = (n: number) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "\ufffd");
const unxml = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => e[0] === "#" ? codePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]!);
const xmlEsc = (s: string) => s.replace(/[&<>"']/g, (c) => `&${({ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" } as Record<string, string>)[c]};`);
const tag = (xml: string, name: string) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]!) : undefined; };
const tags = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]!);
const etagOf = (s: string | null | undefined) => s ? s.trim().replace(/^W\//, "").replace(/^"|"$/g, "") : "";

// --- The provider ------------------------------------------------------------------------------------------------

/** How long a directory's listing stands before a use lists it again (S3 has no list of changes, and lists cost). */
export const S3_FRESH_MS = 30_000;
/** Files up to this go in one PutObject; larger ones by a multipart upload in parts of S3_PART (5 MiB to 5 GiB, at most 10,000). */
export const S3_SINGLE = 16 * 1024 * 1024;
export const S3_PART = 8 * 1024 * 1024;
/** Copies and deletes at once (a directory's rename, deletes where DeleteObjects is refused). */
const AT_ONCE = 4;
/** DeleteObjects takes at most this many keys. */
const DELETE_MOST = 1000;
const TRIES = 5;
const CALL_MS = 60_000;
/** Over its limit: nothing is asked of the bucket for this long, doubling with each refusal up to an hour. */
const HOLD_FIRST_MS = 60_000, HOLD_MOST_MS = 60 * 60_000;

/** What the user is told when the browser could read no answer at all (fetch's TypeError): offline, a wrong endpoint, or no CORS rule for this site. */
export const S3_UNREACHED = "the bucket could not be reached: this computer is offline, the endpoint or region is wrong, or the bucket does not allow this site (add the CORS rule Configure shows)";
/** A HEAD refused (403, or 400) says nothing of why, having no body: the look is made again as a listing, whose refusal does. */
const HEAD_REFUSED = "head/refused";

/** A refusal from S3 as CloudFS's words; `over` marks the storage being full or over a cap (held, tried again later). */
interface Refusal { kind: CloudError["kind"]; summary: string; over?: boolean; reads?: boolean; skew?: number }

/** S3's error (its code and message, never the request it echoes) as CloudFS reads errors. */
export function s3Refusal(status: number, code: string, message: string, bucket: string, serverTime?: string, now = Date.now()): Refusal {
  const said = message ? `${code || status}: ${message}` : code || `HTTP ${status}`;
  if (code === "RequestTimeTooSkewed" || code === "RequestExpired" && serverTime) {
    const server = serverTime ? Date.parse(serverTime) : NaN;
    return { kind: "call", summary: `clock: this computer's clock is too far from the bucket's (${said}): set the clock right`, ...(Number.isFinite(server) ? { skew: server - now } : {}) };
  }
  if (code === "InvalidAccessKeyId" || code === "SignatureDoesNotMatch" || code === "InvalidToken" || code === "ExpiredToken") return { kind: "auth", summary: `key: the key is not accepted (${code}): check the access key id and the secret key` };
  if (code === "AuthorizationHeaderMalformed" || code === "IllegalLocationConstraintException" || code === "PermanentRedirect" || code === "TemporaryRedirect") return { kind: "auth", summary: `region: the region or the endpoint is not the bucket's (${said})` };
  if (code === "NoSuchBucket") return { kind: "auth", summary: `bucket: there is no bucket named ${bucket} at this endpoint` };
  // (A download cap holds reads alone: what is saved still goes, and what this browser keeps can still be read.)
  if (/download/i.test(message) && /cap|quota|exceed|limit/i.test(`${code} ${message}`) && (status === 403 || status === 429 || status === 503)) return { kind: "busy", summary: `download_limit: the storage's download limit for today is reached (${said})`, over: true, reads: true };
  if (/cap|quota|exceed|limit/i.test(`${code} ${message}`) && (status === 403 || status === 429 || status === 507 || status === 503) && code !== "SlowDown") return { kind: "busy", summary: `over_limit: the storage is full or over its limit for today (${said})`, over: true };
  if (code === "SlowDown" || status === 429 || status === 503 || code === "ConditionalRequestConflict") return { kind: "busy", summary: `busy: ${said}` };
  if (status === 412 || code === "PreconditionFailed") return { kind: "call", summary: "path/conflict/file" };
  if (code === "NoSuchKey" || code === "NoSuchUpload" || status === 404) return { kind: "call", summary: "path/not_found" };
  if (code === "AccessDenied" || status === 403) return { kind: "call", summary: `no_write_permission: the key may not do this (${said}); a key limited to this bucket needs listing, reading, writing and deleting` };
  if (code === "EntityTooLarge") return { kind: "call", summary: `path/insufficient_space: ${said}` };
  return { kind: "call", summary: said };
}

/**
 * An error S3 put in a 200's body (CopyObject, CompleteMultipartUpload): as the status it stands for. InternalError,
 * SlowDown and ServiceUnavailable are busy (tried again later, never a refusal that drops a change).
 */
function bodyError(xml: string, bucket: string, who: string): CloudError {
  const code = tag(xml, "Code") ?? "", message = tag(xml, "Message") ?? "";
  const status = code === "SlowDown" || code === "ServiceUnavailable" ? 503 : code === "InternalError" || !code ? 500 : 400;
  const r = s3Refusal(status, code, message, bucket);
  return new CloudError(r.kind === "busy" || status >= 500 ? "busy" : r.kind, r.summary, status, who);
}

type Answer = { res: Response; text: string };

export class S3Bucket implements CloudProvider {
  readonly name = "S3-compatible bucket";
  readonly can = { longpoll: false, batch: false, copy: true };
  readonly ignored: ReadonlySet<string> = new Set();
  readonly freshMs = S3_FRESH_MS;
  readonly #fetch: Fetch;
  readonly #settings: () => Promise<string>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #parsed: { text: string; s: S3Settings } | null = null;
  /** The bucket's clock less this one's, as a refusal said (RequestTimeTooSkewed), added to each request's time. */
  #skew = 0;
  /** Over its limit: nothing asked before this; the next hold's length; why. */
  #heldUntil = 0;
  #holdMs = HOLD_FIRST_MS;
  #heldWhy = "";
  /** Over its download limit: no object is read before this (lists, writes and deletes still go); why. */
  #readsHeldUntil = 0;
  #readsHeldWhy = "";
  /** Conditional writes, each header apart: as Test found, else tried until the bucket refuses the header. */
  #ifMatch: boolean | null = null;
  #ifNoneMatch: boolean | null = null;
  /** DeleteObjects refused by this bucket: deletes go one at a time. */
  #multiDelete = true;
  /** Sync now: the bucket is asked again at once, whatever the pause after a cap (the next refusal starts another). */
  release(): void { this.#heldUntil = 0; this.#readsHeldUntil = 0; }
  /** Told when conditional writes are found missing (CloudFS logs it once). */
  onNote: ((note: string) => void) | null = null;

  constructor(fetch: Fetch, settings: (stale?: string) => Promise<string>, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)), now: () => number = Date.now) {
    this.#fetch = fetch;
    this.#settings = () => settings();
    this.#sleep = sleep;
    this.#now = now;
  }

  async #s(): Promise<S3Settings> {
    const text = await this.#settings();
    if (this.#parsed?.text === text) return this.#parsed.s;
    const s = parseS3Settings(text);
    if (typeof s === "string") throw new CloudError("auth", `settings: ${s}`, 0, this.name);
    this.#parsed = { text, s };
    this.#ifMatch = s.ifMatch ?? s.conditional ?? this.#ifMatch;
    this.#ifNoneMatch = s.ifNoneMatch ?? s.conditional ?? this.#ifNoneMatch;
    return s;
  }
  /** The key of a path ("" the prefix itself; `dir`: with the slash a directory's marker and listing take). */
  #key(s: S3Settings, path: string, dir = false): string {
    const rel = path.split("/").filter(Boolean).join("/");
    const k = [s.prefix, rel].filter(Boolean).join("/");
    return dir && k ? `${k}/` : k;
  }
  /** A key back to a path ("/a/b"), or null if it is not one shown (outside the prefix, or with an empty, "." or ".." part). */
  #path(s: S3Settings, key: string): string | null {
    const top = s.prefix ? `${s.prefix}/` : "";
    if (!key.startsWith(top)) return null;
    const parts = key.slice(top.length).replace(/\/$/, "").split("/");
    if (parts.length === 1 && parts[0] === "") return "";
    if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
    return `/${parts.join("/")}`;
  }

  /** One request, signed, tried again as S3 asks (slow down, a server's error), never left waiting for good. */
  async #call(method: string, key: string, o: { query?: [string, string][]; headers?: Record<string, string>; body?: Uint8Array; ok?: (status: number) => boolean } = {}): Promise<Answer> {
    const s = await this.#s();
    if (this.#now() < this.#heldUntil) throw new CloudError("busy", this.#heldWhy, 0, this.name);
    const reading = (method === "GET" || method === "HEAD") && key !== "" && !o.query?.length;
    if (reading && this.#now() < this.#readsHeldUntil) throw new CloudError("busy", this.#readsHeldWhy, 0, this.name);
    const url = new URL(s.endpoint);
    // (A bucket with a dot in its name goes path-style: `my.bucket.host` is not covered by the host's wildcard certificate.)
    const virtual = s.style === "virtual" && !s.bucket.includes(".");
    const host = virtual ? `${s.bucket}.${url.host}` : url.host;
    // (The bucket itself, for a listing or DeleteObjects: "/bucket" path-style, "/" virtual-hosted.)
    const path = virtual ? `/${uriEncode(key, true)}` : key ? `/${s.bucket}/${uriEncode(key, true)}` : `/${s.bucket}`;
    const query = o.query ?? [];
    const body = o.body;
    const payloadHash = await sha256Hex(body ?? new Uint8Array(0));
    let skewTried = false;
    for (let attempt = 0; ; attempt++) {
      const headers = await signV4({ method, host, path, query, headers: o.headers ?? {}, payloadHash, region: s.region, service: "s3", keyId: s.keyId, secret: s.secret, now: this.#now() + this.#skew });
      const qs = canonicalQuery(query);
      const target = `${url.protocol}//${host}${path}${qs ? `?${qs}` : ""}`;
      let res: Response;
      try {
        const stop = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, no) => { timer = setTimeout(() => { stop.abort(); no(new Error("no answer")); }, CALL_MS + (body?.length ?? 0) / 20); });
        try {
          // (No host header: the browser sets it, as signed. No cookie or other credential of this site's goes with it, no
          // answer comes from the browser's cache, which could be an object's old ETag, and a redirect is not followed:
          // it means the endpoint or the region is not the bucket's.)
          res = await Promise.race([this.#fetch(target, { method, headers, ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}), signal: stop.signal, credentials: "omit", cache: "no-store", redirect: "manual" }), late]);
        } finally { clearTimeout(timer); }
      } catch {
        throw new CloudError("offline", S3_UNREACHED, 0, this.name);
      }
      if (res.ok || o.ok?.(res.status)) {
        this.#holdMs = HOLD_FIRST_MS;
        return { res, text: "" };
      }
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        throw new CloudError("auth", `region: the bucket answered from another address (a redirect): the endpoint or the region is not the bucket's`, res.status, this.name);
      }
      // (Where the CORS rule exposes it, the bucket's own region: said when it is not the one given.)
      const region = res.headers.get("x-amz-bucket-region");
      if (region && region !== s.region && (res.status === 301 || res.status === 400 || res.status === 403)) {
        throw new CloudError("auth", `region: the bucket is in the region ${region}, not ${s.region}: set the region to ${region}`, res.status, this.name);
      }
      if (method === "HEAD" && (res.status === 403 || res.status === 400)) throw new CloudError("call", HEAD_REFUSED, res.status, this.name);
      const text = method === "HEAD" ? "" : await res.text().catch(() => "");
      const r = s3Refusal(res.status, tag(text, "Code") ?? "", tag(text, "Message") ?? "", s.bucket, tag(text, "ServerTime"), this.#now() + this.#skew);
      if (r.skew !== undefined && !skewTried) { skewTried = true; this.#skew += r.skew; this.onNote?.(`the bucket's clock and this computer's differ by ${Math.round(r.skew / 1000)} s: requests are dated by the bucket's`); continue; }
      if (r.reads) {
        this.#readsHeldUntil = this.#now() + 15 * 60_000;
        this.#readsHeldWhy = r.summary;
        throw new CloudError("busy", r.summary, res.status, this.name);
      }
      if (r.over) {
        // (Asked again only after a pause that doubles with each refusal, up to an hour: a refused request is wasted.)
        this.#heldUntil = this.#now() + this.#holdMs;
        this.#heldWhy = `${r.summary}; tried again in ${Math.round(this.#holdMs / 60_000)} min`;
        this.#holdMs = Math.min(HOLD_MOST_MS, this.#holdMs * 2);
        throw new CloudError("busy", this.#heldWhy, res.status, this.name);
      }
      if (r.kind === "busy" || (res.status >= 500 && res.status !== 501 && res.status !== 507)) {
        if (attempt + 1 >= TRIES) throw new CloudError("busy", r.summary, res.status, this.name);
        const asked = Number(res.headers.get("Retry-After") ?? NaN);
        await this.#sleep(Number.isFinite(asked) && asked >= 0 ? Math.min(asked, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      throw new CloudError(r.kind, r.summary, res.status, this.name);
    }
  }

  // --- Listing ---

  /** Every key under `key` (a directory's, with its slash), with a delimiter for one level: files and directories. */
  async #list(key: string, delimiter: boolean, most = 0): Promise<{ files: { key: string; etag: string; size: number; modified: number }[]; dirs: string[] }> {
    const files: { key: string; etag: string; size: number; modified: number }[] = [], dirs: string[] = [];
    for (let token = ""; ;) {
      const query: [string, string][] = [["list-type", "2"], ["prefix", key], ...(delimiter ? [["delimiter", "/"] as [string, string]] : []), ...(token ? [["continuation-token", token] as [string, string]] : []), ...(most ? [["max-keys", String(most)] as [string, string]] : [])];
      const { res } = await this.#call("GET", "", { query });
      const xml = await res.text();
      for (const c of tags(xml, "Contents")) files.push({ key: tag(c, "Key") ?? "", etag: etagOf(tag(c, "ETag")), size: Number(tag(c, "Size") ?? 0), modified: Date.parse(tag(c, "LastModified") ?? "") || 0 });
      for (const p of tags(xml, "CommonPrefixes")) dirs.push(tag(p, "Prefix") ?? "");
      token = tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") ?? "" : "";
      if (!token || most) break;
    }
    return { files, dirs };
  }
  #entries(s: S3Settings, l: { files: { key: string; etag: string; size: number; modified: number }[]; dirs: string[] }, self: string): CloudEntry[] {
    const out: CloudEntry[] = [];
    for (const d of l.dirs) {
      const p = this.#path(s, d);
      if (p) out.push({ tag: "folder", path: p, name: p.slice(p.lastIndexOf("/") + 1) });
    }
    for (const f of l.files) {
      if (f.key === self) continue;
      const p = this.#path(s, f.key);
      if (!p) continue;
      const name = p.slice(p.lastIndexOf("/") + 1);
      // (A directory's marker; any other object ending in "/" is one too.)
      if (f.key.endsWith("/")) out.push({ tag: "folder", path: p, name });
      else out.push({ tag: "file", path: p, name, rev: f.etag, hash: f.etag, size: f.size, modified: f.modified });
    }
    return out;
  }

  /** Everything under the prefix (or under `path` in it), all pages taken here: the first listing, or a directory's again. */
  async listAll(path = ""): Promise<CloudPage> {
    const s = await this.#s();
    const key = this.#key(s, path, true);
    return { entries: this.#entries(s, await this.#list(key, false), key), cursor: "s3", more: false };
  }
  /** (No list of changes: the whole listing is asked for again.) */
  async listMore(): Promise<CloudPage> { throw new CloudError("call", "reset", 0, this.name); }
  /** One directory as it is now, its files and directories (a delimiter listing). */
  async listDir(path: string): Promise<CloudEntry[]> {
    const s = await this.#s();
    const key = this.#key(s, path, true);
    return this.#entries(s, await this.#list(key, true), key);
  }

  // --- Reading ---

  async download(path: string, start?: number, end?: number): Promise<Uint8Array> {
    return (await this.downloadWith(path, start, end)).data;
  }
  async downloadWith(path: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array; entry: CloudEntry | null }> {
    const s = await this.#s();
    const range: Record<string, string> = start !== undefined ? { range: `bytes=${start}-${end !== undefined ? end - 1 : ""}` } : {};
    const { res } = await this.#call("GET", this.#key(s, path), { headers: range });
    let data: Uint8Array;
    if (got && res.body) {
      const pieces: Uint8Array[] = [];
      let size = 0;
      for (const reader = res.body.getReader(); ;) { const { done, value } = await reader.read(); if (done) break; pieces.push(value); size += value.length; got(value.length); }
      data = new Uint8Array(size);
      for (let at = 0, i = 0; i < pieces.length; at += pieces[i]!.length, i++) data.set(pieces[i]!, at);
    } else data = new Uint8Array(await res.arrayBuffer());
    // (A gateway that passed over the Range gives the whole object: the slice asked for is cut from it.)
    if (start !== undefined && res.status === 200) data = data.slice(start, end !== undefined ? end : undefined);
    const etag = etagOf(res.headers.get("ETag"));
    if (!etag || start !== undefined) return { data, entry: null };
    return { data, entry: { tag: "file", path, name: path.slice(path.lastIndexOf("/") + 1), rev: etag, hash: etag, size: data.length, modified: Date.parse(res.headers.get("Last-Modified") ?? "") || this.#now() } };
  }

  /**
   * The object's ETag now (null: none). A HEAD refused says nothing of why (it has no body): a cap reached (Backblaze
   * B2's 403), a clock that differs or a key that may not read look alike. So it is asked again as a listing of that one
   * key, whose refusal is read as any other (a cap holds what waits, and it is tried again later), and whose answer, if
   * the listing is allowed, does as well.
   */
  async #head(key: string): Promise<{ etag: string; size: number; modified: number } | null> {
    try {
      const { res } = await this.#call("HEAD", key);
      return { etag: etagOf(res.headers.get("ETag")), size: Number(res.headers.get("Content-Length") ?? 0), modified: Date.parse(res.headers.get("Last-Modified") ?? "") || 0 };
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && e.summary === "path/not_found") return null;
      if (!(e instanceof CloudError && e.summary === HEAD_REFUSED)) throw e;
    }
    const f = (await this.#list(key, false, 1)).files.find((x) => x.key === key);
    return f ? { etag: f.etag, size: f.size, modified: f.modified } : null;
  }

  async metadata(path: string): Promise<CloudEntry | null> {
    const s = await this.#s(), key = this.#key(s, path), name = path.slice(path.lastIndexOf("/") + 1);
    const h = key ? await this.#head(key) : null;
    if (h) return { tag: "file", path, name, rev: h.etag, hash: h.etag, size: h.size, modified: h.modified };
    const under = await this.#list(this.#key(s, path, true), false, 1);
    return under.files.length || under.dirs.length ? { tag: "folder", path, name } : null;
  }

  // --- Writing ---

  /** Whether a write may carry If-Match, and If-None-Match, here (null: not known yet: tried). */
  get ifMatch(): boolean | null { return this.#ifMatch; }
  get ifNoneMatch(): boolean | null { return this.#ifNoneMatch; }
  #noConditions(header: "If-Match" | "If-None-Match", why: string): void {
    if ((header === "If-Match" ? this.#ifMatch : this.#ifNoneMatch) === false) return;
    if (header === "If-Match") this.#ifMatch = false; else this.#ifNoneMatch = false;
    this.onNote?.(`the bucket refuses ${header} on writes (${why}): such a write asks for the object's tag first, so a change made elsewhere in that moment can be overwritten`);
  }
  /** A refusal of the conditional headers themselves (not a condition unmet): NotImplemented, or a header said to be wrong. */
  static #refusesHeaders(e: unknown): boolean {
    return e instanceof CloudError && e.kind === "call" && (e.status === 501 || (e.status === 400 && /If-None-Match|If-Match|header|NotImplemented|InvalidArgument|InvalidRequest/i.test(e.summary)));
  }

  /**
   * A PutObject (or `send`'s own write) on the condition asked: by the header where the bucket honours it, else by a look
   * just before. An update of an object no longer there (deleted elsewhere: Amazon S3 answers an If-Match with 404) is
   * `path/conflict/gone`, a conflict like any other, never a refusal: the caller saves the bytes again as a new file.
   */
  async #conditionally<T>(key: string, cond: { match?: string; none?: boolean }, send: (headers: Record<string, string>) => Promise<T>): Promise<T> {
    if (!cond.match && !cond.none) return send({});
    const header = cond.match ? "If-Match" : "If-None-Match";
    if ((cond.match ? this.#ifMatch : this.#ifNoneMatch) !== false) {
      try {
        return await send(cond.match ? { "if-match": `"${cond.match}"` } : { "if-none-match": "*" });
      } catch (e) {
        if (cond.match && e instanceof CloudError && e.kind === "call" && e.summary === "path/not_found") throw new CloudError("call", "path/conflict/gone", 412, this.name);
        if (!S3Bucket.#refusesHeaders(e)) throw e;
        this.#noConditions(header, e instanceof CloudError ? e.summary : String(e));
      }
    }
    // (No conditional write here: the object is looked at first, and the moment between is a window.)
    const now = await this.#head(key);
    if (cond.none && now !== null) throw new CloudError("call", "path/conflict/file", 412, this.name);
    if (cond.match && now === null) throw new CloudError("call", "path/conflict/gone", 412, this.name);
    if (cond.match && now!.etag !== cond.match) throw new CloudError("call", "path/conflict/file", 412, this.name);
    return send({});
  }

  async upload(path: string, data: Uint8Array, mode: CloudWriteMode, modified: number, autorename = false, sent?: (bytes: number) => void): Promise<CloudEntry> {
    const s = await this.#s();
    const dot = path.lastIndexOf("."), slash = path.lastIndexOf("/");
    const stem = dot > slash + 1 ? path.slice(0, dot) : path, ext = dot > slash + 1 ? path.slice(dot) : "";
    for (let i = 0; ; i++) {
      const at = i === 0 ? path : `${stem} (${i})${ext}`;
      const key = this.#key(s, at);
      const cond = typeof mode === "object" ? { match: mode.update } : mode === "add" ? { none: true } : {};
      let etag: string;
      try {
        etag = await this.#conditionally(key, cond, (headers) => data.length <= S3_SINGLE ? this.#put(key, data, headers) : this.#multipart(key, data, headers, sent));
      } catch (e) {
        // (Refused on its condition, but what is there now is these very bytes: an earlier try of this write was stored,
        // its answer lost, and a retry met it. Saved, not a conflict, and no copy is made of it.)
        const mine = e instanceof CloudError && e.summary === "path/conflict/file" && data.length <= S3_SINGLE ? await this.#head(key).catch(() => null) : null;
        if (mine && mine.etag === hex(md5(data))) etag = mine.etag;
        else if (!(autorename && mode === "add" && e instanceof CloudError && e.summary === "path/conflict/file") || i > 100) throw e;
        else continue;
      }
      sent?.(data.length);
      return { tag: "file", path: at, name: at.slice(at.lastIndexOf("/") + 1), rev: etag, hash: etag, size: data.length, modified };
    }
  }

  async #put(key: string, data: Uint8Array, headers: Record<string, string>): Promise<string> {
    const { res } = await this.#call("PUT", key, { headers: { "content-type": "application/octet-stream", ...headers }, body: data });
    const etag = etagOf(res.headers.get("ETag"));
    if (!etag) throw new CloudError("call", "cors: the bucket's CORS rule does not let this site read ETag: add ETag to its exposed headers", 0, this.name);
    return etag;
  }

  /** A multipart upload: parts in turn, then completed on the condition asked; given up (aborted) on any failure. */
  async #multipart(key: string, data: Uint8Array, headers: Record<string, string>, sent?: (bytes: number) => void): Promise<string> {
    const made = await this.#call("POST", key, { query: [["uploads", ""]], headers: { "content-type": "application/octet-stream" } });
    const id = tag(await made.res.text(), "UploadId");
    if (!id) throw new CloudError("call", "no multipart upload was begun", 0, this.name);
    try {
      const part = Math.max(S3_PART, Math.ceil(data.length / 10_000));
      const etags: string[] = [];
      for (let at = 0, n = 1; at < data.length; at += part, n++) {
        const { res } = await this.#call("PUT", key, { query: [["partNumber", String(n)], ["uploadId", id]], body: data.subarray(at, Math.min(data.length, at + part)) });
        const etag = etagOf(res.headers.get("ETag"));
        if (!etag) throw new CloudError("call", "cors: the bucket's CORS rule does not let this site read ETag: add ETag to its exposed headers", 0, this.name);
        etags.push(etag);
        sent?.(Math.min(data.length, at + part));
      }
      const body = enc.encode(`<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${xmlEsc(e)}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`);
      let res: Response;
      try {
        ({ res } = await this.#call("POST", key, { query: [["uploadId", id]], headers: { "content-type": "application/xml", ...headers }, body }));
      } catch (e) {
        if (!(e instanceof CloudError && e.kind === "call" && e.summary === "path/not_found")) throw e;
        // (NoSuchUpload: a completion tried again after a server's error whose first try was made. The object there is
        // this upload if its tag is the one S3 gives these parts; else the upload is begun again, later: never a refusal.)
        const expected = `${hex(md5(new Uint8Array(etags.flatMap((t) => (t.match(/../g) ?? []).map((b) => parseInt(b, 16))))))}-${etags.length}`;
        const now = await this.#head(key).catch(() => null);
        if (now?.etag === expected) return expected;
        throw new CloudError("busy", "the multipart upload was lost by the bucket: it is sent again", 503, this.name);
      }
      const xml = await res.text();
      // (S3 may answer 200 and say the error in the body.)
      if (/<Error>/.test(xml)) throw bodyError(xml, "", this.name);
      return etagOf(tag(xml, "ETag")) || etagOf(res.headers.get("ETag"));
    } catch (e) {
      await this.#call("DELETE", key, { query: [["uploadId", id]] }).catch(() => {});
      // (A part's NoSuchUpload: the upload was ended elsewhere. Sent again later, never taken for the object being gone.)
      if (e instanceof CloudError && e.kind === "call" && e.summary === "path/not_found") throw new CloudError("busy", "the multipart upload was ended by the bucket: it is sent again", 503, this.name);
      throw e;
    }
  }

  async createFolder(path: string): Promise<CloudEntry> {
    const s = await this.#s();
    await this.#put(this.#key(s, path, true), new Uint8Array(0), {});
    return { tag: "folder", path, name: path.slice(path.lastIndexOf("/") + 1) };
  }

  // --- Deleting ---

  /** Deletes keys: DeleteObjects a thousand at a time where the bucket takes it, else one by one, a few at once. */
  async #deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length && this.#multiDelete; i += DELETE_MOST) {
      const some = keys.slice(i, i + DELETE_MOST);
      if (some.length === 1) { await this.#call("DELETE", some[0]!); continue; }
      const body = enc.encode(`<Delete><Quiet>true</Quiet>${some.map((k) => `<Object><Key>${xmlEsc(k)}</Key></Object>`).join("")}</Delete>`);
      try {
        const { res } = await this.#call("POST", "", { query: [["delete", ""]], headers: { "content-type": "application/xml", "content-md5": base64(md5(body)) }, body });
        const xml = await res.text();
        const failed = tags(xml, "Error").map((e) => `${tag(e, "Key")}: ${tag(e, "Code")}`).filter((x) => !/NoSuchKey/.test(x));
        if (failed.length) throw new CloudError("call", `not deleted: ${failed.slice(0, 3).join(", ")}`, 0, this.name);
      } catch (e) {
        if (!(e instanceof CloudError && e.kind === "call" && (e.status === 501 || e.status === 400 || e.status === 405))) throw e;
        this.#multiDelete = false;
        keys = keys.slice(i);
        break;
      }
    }
    if (this.#multiDelete) return;
    let next = 0, stop: unknown = null;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
      while (stop === null && next < keys.length) { const k = keys[next++]!; await this.#call("DELETE", k).catch((e: unknown) => { stop ??= e; }); }
    }));
    if (stop !== null) throw stop;
  }

  /** A file (only if still at `rev`, when given: looked at first, as S3 has no conditional delete everywhere), or a directory with all it holds. */
  async remove(path: string, rev?: string | null): Promise<void> {
    const s = await this.#s(), key = this.#key(s, path);
    if (!key) throw new CloudError("call", "path_lookup/not_found", 404, this.name);
    if (rev) {
      const now = await this.#head(key);
      if (!now) throw new CloudError("call", "path_lookup/not_found", 404, this.name);
      if (now.etag !== rev) throw new CloudError("call", "path_write/conflict", 409, this.name);
      await this.#call("DELETE", key);
      return;
    }
    const under = await this.#list(`${key}/`, false);
    // (Never what the folder holds that OSSys does not show, keys with an empty, "." or ".." part written by another
    // tool: they were not seen, so not chosen to go. The folder is kept, and shown again.)
    const hidden = under.files.filter((f) => f.key !== `${key}/` && this.#path(s, f.key) === null);
    if (hidden.length) throw new CloudError("call", `path/hidden: it holds ${hidden.length} object${hidden.length === 1 ? "" : "s"} OSSys does not show (such as ${hidden[0]!.key}), written by another tool`, 409, this.name);
    await this.#deleteKeys(under.files.length ? [...under.files.map((f) => f.key), ...(under.files.some((f) => f.key === `${key}/`) ? [] : [`${key}/`])] : [key, `${key}/`]);
  }

  /** Several: each directory's files looked at in one listing, those unchanged deleted together. */
  async removeBatch(entries: { path: string; rev?: string | null }[]): Promise<(string | null)[]> {
    const s = await this.#s();
    const out: (string | null)[] = new Array(entries.length).fill(null);
    const byDir = new Map<string, number[]>();
    entries.forEach((e, i) => {
      if (!e.rev) return;
      const dir = e.path.slice(0, e.path.lastIndexOf("/"));
      byDir.set(dir, [...(byDir.get(dir) ?? []), i]);
    });
    const doomed: string[] = [];
    for (const [dir, which] of byDir) {
      const l = await this.#list(this.#key(s, dir, true), true);
      const tagsNow = new Map(l.files.map((f) => [f.key, f.etag]));
      for (const i of which) {
        const key = this.#key(s, entries[i]!.path), now = tagsNow.get(key);
        if (now === undefined) out[i] = "path_lookup/not_found";
        else if (now !== entries[i]!.rev) out[i] = "path_write/conflict";
        else doomed.push(key);
      }
    }
    await this.#deleteKeys(doomed);
    for (const [i, e] of entries.entries()) {
      if (e.rev) continue;
      try { await this.remove(e.path, null); } catch (err) {
        if (err instanceof CloudError && err.kind === "call") out[i] = err.summary; else throw err;
      }
    }
    return out;
  }

  // --- Renaming and copying ---

  async #copyKey(from: string, to: string): Promise<string> {
    const s = await this.#s();
    const { res } = await this.#call("PUT", to, { headers: { "x-amz-copy-source": `/${s.bucket}/${uriEncode(from, true)}` } });
    const xml = await res.text();
    if (/<Error>/.test(xml)) throw bodyError(xml, s.bucket, this.name);
    return etagOf(tag(xml, "ETag"));
  }

  /**
   * A file: CopyObject, then the old one deleted. A directory: each object under it copied (AT_ONCE at a time), and only
   * once every copy is made are the old ones deleted. A failure while copying deletes the copies made (as far as it can)
   * and leaves the old names as they were; one while deleting leaves both names, the new one whole: said in the error.
   */
  async move(from: string, to: string): Promise<CloudEntry> {
    const s = await this.#s(), a = this.#key(s, from), b = this.#key(s, to), name = to.slice(to.lastIndexOf("/") + 1);
    try {
      const etag = await this.#copyKey(a, b);
      await this.#call("DELETE", a);
      return { tag: "file", path: to, name, rev: etag, hash: etag };
    } catch (e) {
      if (!(e instanceof CloudError && e.kind === "call" && e.summary === "path/not_found")) throw e;
    }
    const all = (await this.#list(`${a}/`, false)).files.map((f) => f.key);
    if (!all.length) throw new CloudError("call", "path/not_found", 404, this.name);
    const made: string[] = [];
    let next = 0, stop: unknown = null;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, all.length) }, async () => {
      while (stop === null && next < all.length) {
        const k = all[next++]!, dest = `${b}/${k.slice(a.length + 1)}`;
        try { await this.#copyKey(k, dest); made.push(dest); } catch (e) { stop ??= e; }
      }
    }));
    if (stop !== null) {
      await this.#deleteKeys(made).catch(() => {});
      throw stop;
    }
    try { await this.#deleteKeys(all); } catch (e) {
      throw new CloudError(e instanceof CloudError ? e.kind : "call", `moved to ${to}, but some of ${from} could not be deleted and is still there (${e instanceof Error ? e.message : String(e)})`, 0, this.name);
    }
    return { tag: "folder", path: to, name };
  }

  async copy(from: string, to: string): Promise<CloudEntry> {
    const s = await this.#s();
    const etag = await this.#copyKey(this.#key(s, from), this.#key(s, to));
    const h = await this.#head(this.#key(s, to)).catch(() => null);
    return { tag: "file", path: to, name: to.slice(to.lastIndexOf("/") + 1), rev: etag || h?.etag, hash: etag || h?.etag, ...(h ? { size: h.size, modified: h.modified } : {}) };
  }

  /** S3 says nothing of space: unknown, as a host folder's. */
  async space(): Promise<CloudSpace> { return { used: 0, free: 0, total: 0, team: false }; }
}

// --- Test, and the CORS rule -----------------------------------------------------------------------------------

/** What Test found: whether the bucket can be used, what to say, and which conditional writes it honours. */
export interface S3Probe { ok: boolean; report: string; conditional: boolean; ifMatch: boolean; ifNoneMatch: boolean }

/**
 * Test: a signed listing, then a small object written (If-None-Match: *), written again on the same condition (which
 * must be refused: so If-None-Match is found honoured), written on If-Match with a tag it does not have (which must be
 * refused too: so If-Match is), and deleted. Each condition is kept apart: a bucket may honour one and pass over the
 * other, and a write uses the look before it for whichever is not honoured. (The condition on completing a multipart
 * upload, files over 16 MiB, is taken to follow If-Match's and If-None-Match's: trying it would cost a 5 MiB part.)
 * What goes wrong is said as exactly as S3 says it.
 */
export async function probeBucket(fetch: Fetch, settings: string, now: () => number = Date.now, refused: readonly string[] = []): Promise<S3Probe> {
  const no = { ok: false, conditional: false, ifMatch: false, ifNoneMatch: false };
  const parsed = parseS3Settings(settings, refused);
  if (typeof parsed === "string") return { ...no, report: `Not tried: ${parsed}, please.` };
  const notes: string[] = [];
  const b = new S3Bucket(fetch, async () => JSON.stringify({ ...parsed, conditional: undefined, ifMatch: undefined, ifNoneMatch: undefined }), async () => {}, now);
  b.onNote = (n) => notes.push(n);
  const says = (e: unknown) => {
    const s = e instanceof CloudError ? e.summary : String(e);
    const why = s.replace(/^(key|region|bucket|clock|cors|over_limit|busy|no_write_permission): /, "");
    return why.charAt(0).toUpperCase() + why.slice(1);
  };
  try { await b.listDir(""); } catch (e) {
    if (e instanceof CloudError && e.kind === "offline") {
      return { ...no, report: `No answer the browser could read from ${parsed.endpoint}. If you are online, either the endpoint or the region is not the bucket's (a bucket asked at the wrong region's address answers without this site's CORS rule), or the bucket does not allow this site: add the CORS rule below to the bucket, check the endpoint and region, then Test again.` };
    }
    return { ...no, report: `Listing the bucket failed: ${says(e)}.` };
  }
  const probe = `/.ossys-test-${crypto.getRandomValues(new Uint32Array(2)).join("")}`;
  let ignoresNone = false, ignoresMatch = false;
  try {
    try { await b.upload(probe, enc.encode("OSSys's test of this bucket: deleted at once.\n"), "add", now()); } catch (e) {
      if (e instanceof CloudError && e.summary.startsWith("cors:")) throw e;
      if (e instanceof CloudError && e.kind === "call" && e.summary.startsWith("no_write_permission")) return { ...no, report: `Listing works, but writing failed: ${says(e)}.` };
      throw e;
    }
    if (b.ifNoneMatch !== false) {
      try {
        await b.upload(probe, enc.encode("again\n"), "add", now());
        // (Written again although it was there: the condition is passed over.)
        ignoresNone = true;
        notes.push("the bucket ignores If-None-Match: a new file's write asks first whether the name is taken, so one made elsewhere in that moment can be overwritten");
      } catch (e) {
        if (!(e instanceof CloudError && e.summary === "path/conflict/file")) throw e;
      }
    }
    try {
      await b.upload(probe, enc.encode("If-Match, on a tag it does not have\n"), { update: "0".repeat(32) }, now());
      // (Written over although its tag was another: If-Match is passed over.)
      ignoresMatch = true;
      notes.push("the bucket ignores If-Match: an update asks for the object's tag first, so a change made elsewhere in that moment can be overwritten");
    } catch (e) {
      if (!(e instanceof CloudError && e.summary === "path/conflict/file")) throw e;
    }
  } catch (e) {
    await b.remove(probe, null).catch(() => {});
    return { ...no, report: `Listing works, but writing a test object failed: ${says(e)}.` };
  }
  const ifNoneMatch = b.ifNoneMatch !== false && !ignoresNone, ifMatch = b.ifMatch !== false && !ignoresMatch, conditional = ifMatch && ifNoneMatch;
  try { await b.remove(probe, null); } catch (e) {
    return { ok: false, conditional, ifMatch, ifNoneMatch, report: `Listing and writing work, but deleting the test object (${probe.slice(1)}) failed: ${says(e)}. Delete it by hand.` };
  }
  const how = conditional ? "Conditional writes: yes, both If-Match and If-None-Match (a change made elsewhere is never overwritten: both are kept)."
    : !ifMatch && !ifNoneMatch ? "Conditional writes: no (OSSys looks at each object just before writing it; a change made elsewhere in that moment can be overwritten)."
    : `Conditional writes: ${ifMatch ? "If-Match" : "If-None-Match"} only (for ${ifMatch ? "a new file" : "an update"}, OSSys looks just before writing; a change made elsewhere in that moment can be overwritten).`;
  return { ok: true, conditional, ifMatch, ifNoneMatch, report: `It works: the bucket was listed, and a test object written and deleted. ${how}${notes.length ? ` Note: ${notes.join("; ")}.` : ""}` };
}

/** The presets Configure offers, the endpoint pattern each fills ({region}, {account}), its addressing, and how its CORS rule is set. */
export const S3_PRESETS: Record<string, { name: string; endpoint: string; region: string; style: "path" | "virtual"; cors: "s3" | "b2"; how: string }> = {
  b2: { name: "Backblaze B2", endpoint: "https://s3.{region}.backblazeb2.com", region: "us-west-004", style: "path", cors: "b2",
    how: "In Backblaze's web pages: the bucket's CORS Rules ▸ custom rules: paste this (or with the b2 command: b2 bucket update --cors-rules '<this>' <bucket>)." },
  r2: { name: "Cloudflare R2", endpoint: "https://{account}.r2.cloudflarestorage.com", region: "auto", style: "path", cors: "s3",
    how: "In Cloudflare's dashboard: R2 ▸ the bucket ▸ Settings ▸ CORS Policy ▸ Edit: paste this." },
  aws: { name: "Amazon S3", endpoint: "https://s3.{region}.amazonaws.com", region: "us-east-1", style: "virtual", cors: "s3",
    how: "In the AWS console: S3 ▸ the bucket ▸ Permissions ▸ Cross-origin resource sharing (CORS) ▸ Edit: paste this." },
  wasabi: { name: "Wasabi", endpoint: "https://s3.{region}.wasabisys.com", region: "us-east-1", style: "path", cors: "s3",
    how: "With any S3 tool (Wasabi's console has no CORS editor): aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'." },
  hetzner: { name: "Hetzner", endpoint: "https://{region}.your-objectstorage.com", region: "fsn1", style: "virtual", cors: "s3",
    how: "With any S3 tool: aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'." },
  scaleway: { name: "Scaleway", endpoint: "https://s3.{region}.scw.cloud", region: "fr-par", style: "virtual", cors: "s3",
    how: "With any S3 tool: aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'." },
  other: { name: "Other", endpoint: "", region: "us-east-1", style: "path", cors: "s3",
    how: "Set it as your provider says, as an S3 CORS configuration (put-bucket-cors)." },
};

/**
 * The headers OSSys sends that a browser asks the bucket about first (a preflight), named one by one: a provider that
 * answers a rule's `*` with a literal `*` does not cover Authorization by it (the Fetch standard's rule).
 */
export const S3_CORS_HEADERS = ["authorization", "content-type", "content-md5", "range", "if-match", "if-none-match", "x-amz-date", "x-amz-content-sha256", "x-amz-copy-source"];
/** What OSSys reads of an answer beyond what a browser always lets it: the tag, and what a refusal or a range tells. */
export const S3_CORS_EXPOSED = ["ETag", "Content-Range", "Retry-After", "x-amz-bucket-region", "x-amz-request-id"];

/** The CORS rule the bucket needs for this site, in the form the preset's provider takes (S3's, which R2 and the others take too; B2's own). */
export function s3CorsRule(origin: string, preset: string): string {
  const form = S3_PRESETS[preset]?.cors ?? "s3";
  if (form === "b2") {
    return JSON.stringify([{ corsRuleName: "ossys", allowedOrigins: [origin], allowedOperations: ["s3_get", "s3_head", "s3_put", "s3_post", "s3_delete"], allowedHeaders: S3_CORS_HEADERS, exposeHeaders: S3_CORS_EXPOSED, maxAgeSeconds: 3600 }], null, 2);
  }
  return JSON.stringify([{ AllowedOrigins: [origin], AllowedMethods: ["GET", "HEAD", "PUT", "POST", "DELETE"], AllowedHeaders: S3_CORS_HEADERS, ExposeHeaders: S3_CORS_EXPOSED, MaxAgeSeconds: 3600 }], null, 2);
}

/** Who the bucket is, for the cache's directory and for messages. */
export function s3Account(s: S3Settings): { account: string; name: string } {
  const host = new URL(s.endpoint).host;
  return { account: `s3:${host}/${s.bucket}${s.prefix ? `/${s.prefix}` : ""}`, name: `${s.bucket}${s.prefix ? `/${s.prefix}` : ""} at ${host}` };
}
