// A stand-in for an S3-compatible bucket, as much of the S3 REST API as CloudFS and Configure use, written to AWS's
// documentation: path-style addressing, every request's Signature Version 4 checked (a wrong key or signature is refused
// as S3 refuses it), ListObjectsV2 with a delimiter and continuation, GetObject with Range, HeadObject, PutObject with
// If-Match / If-None-Match, CopyObject, DeleteObject, DeleteObjects (with its Content-MD5), multipart uploads (completed
// on a condition too), CORS preflights, and modes for what real buckets do: conditional headers refused (as Backblaze
// B2 is reported to), ignored (both, or If-Match alone), a cap reached (403, as B2 says it; on some methods alone, a
// HEAD's refusal having no body), a clock that differs, no CORS rule or only the rule Configure shows, a 200 whose body
// is an error. `handle` answers a Request; `listen` serves it over HTTP for the browser test; `touch` and
// `removeElsewhere` change it as another computer would.
//
// Signatures are checked by a second implementation of Signature Version 4, written here from AWS's description and
// sharing nothing with the client's (`sigV4Of`, node:crypto): the canonical request is made from the request as it
// arrived, its path and query decoded and encoded again, so that a canonicalisation mistake the client makes is refused
// here rather than repeated. It is held to AWS's own examples in cloudfs-s3.test.ts.
import { createHash, createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface Obj { data: Uint8Array; etag: string; modified: number }
interface Upload { key: string; parts: Map<number, Uint8Array> }

const md5hex = (d: Uint8Array) => createHash("md5").update(d).digest("hex");
const sha256 = (d: Uint8Array | string) => createHash("sha256").update(d).digest("hex");

/** RFC 3986 percent-encoding of UTF-8, as SigV4 asks: A-Z a-z 0-9 - . _ ~ kept (and "/" where `path`). */
function awsEncode(s: string, path: boolean): string {
  return [...Buffer.from(s, "utf8")].map((b) => {
    const c = String.fromCharCode(b);
    return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || "-._~".includes(c) || (path && c === "/") ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

/**
 * The signature AWS would compute for a request: its method, the path and query as they arrived (each decoded, then
 * encoded again as SigV4 says), the signed headers' values (trimmed, inner spaces made one), the payload's hash, the
 * scope, and the secret. Independent of the client's signer.
 */
export function sigV4Of(r: { method: string; rawPath: string; rawQuery: string; headers: Record<string, string>; signed: string[]; payloadHash: string; date: string; region: string; service: string; secret: string }): string {
  const path = awsEncode(r.rawPath.split("/").map((p) => decodeURIComponent(p)).join("/"), true);
  const pairs = r.rawQuery ? r.rawQuery.split("&").map((p) => { const i = p.indexOf("="); return i < 0 ? [p, ""] : [p.slice(0, i), p.slice(i + 1)]; }) : [];
  const query = pairs.map(([k, v]) => [awsEncode(decodeURIComponent(k!), false), awsEncode(decodeURIComponent(v!), false)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const lower = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonicalHeaders = r.signed.map((n) => `${n}:${(lower[n] ?? "").trim().split(/\s+/).join(" ")}\n`).join("");
  const request = [r.method, path, query, canonicalHeaders, r.signed.join(";"), r.payloadHash].join("\n");
  const day = r.date.slice(0, 8), scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", r.date, scope, sha256(request)].join("\n");
  const h = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
  const key = h(h(h(h(`AWS4${r.secret}`, day), r.region), r.service), "aws4_request");
  return createHmac("sha256", key).update(toSign, "utf8").digest("hex");
}

/** A CORS rule as S3 takes it (Configure shows one): what the bucket allows, and exposes. */
export interface CorsRule { AllowedOrigins: string[]; AllowedMethods: string[]; AllowedHeaders?: string[]; ExposeHeaders?: string[]; MaxAgeSeconds?: number }
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&${({ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" } as Record<string, string>)[c]};`);

export class FakeS3 {
  /** Where `listen` serves it (`http://localhost:` and a port nobody had). */
  url = "";
  readonly bucket: string;
  readonly keys = new Map<string, string>([["AKIDTEST", "secret/test+key"]]);
  readonly objects = new Map<string, Obj>();
  readonly uploads = new Map<string, Upload>();
  /** Every call ("PUT a/b.txt", "GET ?list"...), for tests to count. */
  readonly calls: string[] = [];
  /** How the bucket takes If-Match / If-None-Match: honoured, refused (501), passed over, or If-None-Match honoured and If-Match passed over. */
  conditional: "yes" | "refuse" | "ignore" | "ignore-match" = "yes";
  /** An If-Match on a key that is not there: 404 NoSuchKey, as Amazon S3 answers, or 412. */
  matchGone: 404 | 412 = 404;
  /** Over its cap: every request refused as B2 refuses one (403). */
  capped = false;
  /** Over its cap for these methods alone ("HEAD", "PUT"...: B2's caps go by the kind of call). */
  cappedMethods = new Set<string>();
  /** CopyObject answers 200 with an InternalError in its body, this many times. */
  copyErrors = 0;
  /** Whether it has a CORS rule for the page (without one the browser reads no answer). */
  cors = true;
  /** Only this rule (Configure's, set by the browser test): a preflight or an answer it does not allow has no CORS headers. */
  corsRule: CorsRule | null = null;
  /** The bucket's clock less the true time. */
  skew = 0;
  /** Keys in a page of a listing. */
  pageSize = 1000;
  /** Whether DeleteObjects is taken. */
  multiDelete = true;
  #uploads = 0;

  constructor(bucket = "ossys-test") { this.bucket = bucket; }

  text(key: string): string | undefined { const o = this.objects.get(key); return o ? new TextDecoder().decode(o.data) : undefined; }
  #put(key: string, data: Uint8Array, etag = md5hex(data)): Obj { const o = { data, etag, modified: Date.now() }; this.objects.set(key, o); return o; }
  touch(key: string, text: string): void { this.#put(key, new TextEncoder().encode(text)); }
  removeElsewhere(key: string): void { this.objects.delete(key); }

  /** The origin of the request being answered (the browser's page), for a strict rule. */
  #origin = "";
  #headers(extra: Record<string, string> = {}): Record<string, string> {
    const rule = this.corsRule;
    if (rule) return { ...(rule.AllowedOrigins.includes(this.#origin) || rule.AllowedOrigins.includes("*") ? { "Access-Control-Allow-Origin": this.#origin, "Access-Control-Expose-Headers": (rule.ExposeHeaders ?? []).join(", "), Vary: "Origin" } : {}), ...extra };
    return { ...(this.cors ? { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "ETag" } : {}), ...extra };
  }
  /** A preflight as S3 answers it for a rule: the origin, the method and every header asked for must be allowed. */
  #preflight(req: Request): Response {
    const rule = this.corsRule!, origin = req.headers.get("origin") ?? "", method = req.headers.get("access-control-request-method") ?? "";
    const asked = (req.headers.get("access-control-request-headers") ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    const allowed = (rule.AllowedHeaders ?? []).map((h) => h.toLowerCase());
    const ok = (rule.AllowedOrigins.includes(origin) || rule.AllowedOrigins.includes("*")) && rule.AllowedMethods.includes(method) && asked.every((h) => allowed.includes("*") || allowed.includes(h));
    if (!ok) { this.refusedPreflights.push(`${method} ${asked.join(",")}`); return new Response(null, { status: 403 }); }
    return new Response(null, { status: 200, headers: { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": rule.AllowedMethods.join(", "), ...(asked.length ? { "Access-Control-Allow-Headers": asked.join(", ") } : {}), "Access-Control-Max-Age": String(rule.MaxAgeSeconds ?? 0), Vary: "Origin" } });
  }
  /** Preflights a strict rule refused (method and headers), for a test to show. */
  readonly refusedPreflights: string[] = [];
  #xml(body: string, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: this.#headers({ "Content-Type": "application/xml", ...extra }) });
  }
  #error(status: number, code: string, message: string, more = ""): Response {
    return this.#xml(`<Error><Code>${code}</Code><Message>${esc(message)}</Message>${more}<RequestId>1</RequestId></Error>`, status);
  }

  /** The request's signature, checked as S3 checks it (by `sigV4Of`, not the client's signer): null if it is good, else the refusal. */
  async #check(req: Request, url: URL, body: Uint8Array): Promise<Response | null> {
    const auth = req.headers.get("authorization") ?? "";
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(auth);
    if (!m) return this.#error(403, "AccessDenied", "No signature");
    const [, keyId, , region, signed, signature] = m;
    const secret = this.keys.get(keyId!);
    if (!secret) return this.#error(403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records.");
    const date = req.headers.get("x-amz-date") ?? "";
    const when = Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    const server = Date.now() + this.skew;
    if (!Number.isFinite(when) || Math.abs(when - server) > 15 * 60_000) {
      return this.#error(403, "RequestTimeTooSkewed", "The difference between the request time and the current time is too large.", `<RequestTime>${date}</RequestTime><ServerTime>${new Date(server).toISOString()}</ServerTime>`);
    }
    const hash = req.headers.get("x-amz-content-sha256") ?? "";
    if (hash !== "UNSIGNED-PAYLOAD" && hash !== sha256(body)) return this.#error(400, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
    const names = signed!.split(";");
    if (!names.includes("host") || !names.includes("x-amz-date") || names.join(";") !== [...names].sort().join(";")) return this.#error(403, "SignatureDoesNotMatch", "The signed headers are not as SigV4 lists them.");
    const headers: Record<string, string> = { host: url.host };
    for (const name of names) {
      if (name === "host") continue;
      const v = req.headers.get(name);
      if (v === null) return this.#error(403, "SignatureDoesNotMatch", "A signed header is missing.");
      headers[name] = v;
    }
    // (The path and query exactly as they came: the stand-in's own canonical form is made from them.)
    const raw = req.url.slice(req.url.indexOf("/", req.url.indexOf("//") + 2));
    const q = raw.indexOf("?");
    const expected = sigV4Of({ method: req.method, rawPath: q < 0 ? raw : raw.slice(0, q), rawQuery: q < 0 ? "" : raw.slice(q + 1), headers, signed: names, payloadHash: hash, date, region: region!, service: "s3", secret });
    if (expected !== signature) return this.#error(403, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided. Check your key and signing method.");
    return null;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.#origin = req.headers.get("origin") ?? "";
    if (req.method === "OPTIONS") {
      if (this.corsRule) return this.#preflight(req);
      if (!this.cors) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, PUT, POST, DELETE", "Access-Control-Allow-Headers": req.headers.get("access-control-request-headers") ?? "*", "Access-Control-Max-Age": "3600" } });
    }
    const body = new Uint8Array(await req.arrayBuffer());
    // (The query as sent: names and values decoded, as S3 reads them.)
    const query: [string, string][] = url.search ? url.search.slice(1).split("&").map((p) => { const [k = "", v = ""] = p.split("="); return [decodeURIComponent(k), decodeURIComponent(v)]; }) : [];
    const q = new Map(query);
    const [, bucket = "", ...rest] = url.pathname.split("/");
    const key = rest.map(decodeURIComponent).join("/");
    this.calls.push(`${req.method} ${key || (q.has("list-type") ? "?list" : q.has("delete") ? "?delete" : "")}`);
    const bad = await this.#check(req, url, body);
    if (bad) return bad;
    if (this.capped || this.cappedMethods.has(req.method)) {
      // (A HEAD's answer has no body, whatever the refusal: so B2's cap reads on a HEAD.)
      if (req.method === "HEAD") return new Response(null, { status: 403, headers: this.#headers() });
      return this.#error(403, "AccessDenied", "Transaction cap exceeded. Increase the cap in your account settings.");
    }
    if (bucket !== this.bucket) return this.#error(404, "NoSuchBucket", "The specified bucket does not exist");
    const cond = (exists: Obj | undefined): Response | null => {
      const match = req.headers.get("if-match"), none = req.headers.get("if-none-match");
      if (!match && !none) return null;
      if (this.conditional === "refuse") return this.#error(501, "NotImplemented", "A header you provided implies functionality that is not implemented");
      if (this.conditional === "ignore") return null;
      if (this.conditional === "ignore-match" && !none) return null;
      if (none === "*" && exists) return this.#error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
      if (match && (!exists || match.replace(/"/g, "") !== exists.etag)) return exists || this.matchGone === 412 ? this.#error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold") : this.#error(404, "NoSuchKey", "The specified key does not exist.");
      return null;
    };

    if (!key && req.method === "GET" && q.get("list-type") === "2") return this.#list(q);
    if (!key && req.method === "POST" && q.has("delete")) {
      if (!this.multiDelete) return this.#error(501, "NotImplemented", "DeleteObjects is not implemented here");
      if (req.headers.get("content-md5") !== createHash("md5").update(body).digest("base64")) return this.#error(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
      for (const m of new TextDecoder().decode(body).matchAll(/<Key>([\s\S]*?)<\/Key>/g)) this.objects.delete(m[1]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
      return this.#xml("<DeleteResult></DeleteResult>");
    }
    const obj = this.objects.get(key);
    if (req.method === "GET" || req.method === "HEAD") {
      if (!obj) return req.method === "HEAD" ? new Response(null, { status: 404, headers: this.#headers() }) : this.#error(404, "NoSuchKey", "The specified key does not exist.");
      const r = /bytes=(\d+)-(\d*)/.exec(req.headers.get("range") ?? "");
      const out = r ? obj.data.slice(Number(r[1]), r[2] ? Number(r[2]) + 1 : undefined) : obj.data;
      return new Response(req.method === "HEAD" ? null : out as Uint8Array<ArrayBuffer>, { status: r ? 206 : 200, headers: this.#headers({ ETag: `"${obj.etag}"`, "Last-Modified": new Date(obj.modified).toUTCString(), "Content-Length": String(req.method === "HEAD" ? obj.data.length : out.length) }) });
    }
    if (req.method === "PUT" && q.has("partNumber")) {
      const u = this.uploads.get(q.get("uploadId") ?? "");
      if (!u) return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
      u.parts.set(Number(q.get("partNumber")), body);
      return new Response(null, { status: 200, headers: this.#headers({ ETag: `"${md5hex(body)}"` }) });
    }
    if (req.method === "PUT" && req.headers.get("x-amz-copy-source")) {
      const from = decodeURIComponent(req.headers.get("x-amz-copy-source")!).replace(new RegExp(`^/${this.bucket}/`), "");
      const src = this.objects.get(from);
      if (!src) return this.#error(404, "NoSuchKey", "The specified key does not exist.");
      if (this.copyErrors > 0) { this.copyErrors -= 1; return this.#xml("<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>"); }
      const o = this.#put(key, src.data.slice(), src.etag);
      return this.#xml(`<CopyObjectResult><ETag>"${o.etag}"</ETag><LastModified>${new Date(o.modified).toISOString()}</LastModified></CopyObjectResult>`);
    }
    if (req.method === "PUT") {
      const no = cond(obj);
      if (no) return no;
      const o = this.#put(key, body);
      return new Response(null, { status: 200, headers: this.#headers({ ETag: `"${o.etag}"` }) });
    }
    if (req.method === "POST" && q.has("uploads")) {
      const id = `up${++this.#uploads}`;
      this.uploads.set(id, { key, parts: new Map() });
      return this.#xml(`<InitiateMultipartUploadResult><Bucket>${this.bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === "POST" && q.has("uploadId")) {
      const u = this.uploads.get(q.get("uploadId")!);
      if (!u) return this.#error(404, "NoSuchUpload", "The specified upload does not exist.");
      const no = cond(obj);
      if (no) return no;
      const numbers = [...new TextDecoder().decode(body).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
      const parts = numbers.map((n) => u.parts.get(n)!);
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      parts.reduce((at, p) => { all.set(p, at); return at + p.length; }, 0);
      const etag = `${createHash("md5").update(Buffer.concat(parts.map((p) => createHash("md5").update(p).digest()))).digest("hex")}-${parts.length}`;
      this.uploads.delete(q.get("uploadId")!);
      const o = this.#put(key, all, etag);
      return this.#xml(`<CompleteMultipartUploadResult><Key>${esc(key)}</Key><ETag>"${o.etag}"</ETag></CompleteMultipartUploadResult>`);
    }
    if (req.method === "DELETE" && q.has("uploadId")) { this.uploads.delete(q.get("uploadId")!); return new Response(null, { status: 204, headers: this.#headers() }); }
    if (req.method === "DELETE") { this.objects.delete(key); return new Response(null, { status: 204, headers: this.#headers() }); }
    return this.#error(400, "InvalidRequest", `not done here: ${req.method} ${url.pathname}${url.search}`);
  }

  #list(q: Map<string, string>): Response {
    const prefix = q.get("prefix") ?? "", delimiter = q.get("delimiter") ?? "", most = Math.min(Number(q.get("max-keys") ?? 1000), this.pageSize);
    const after = q.has("continuation-token") ? Buffer.from(q.get("continuation-token")!, "base64").toString() : "";
    const items: { key: string; dir: boolean }[] = [];
    const dirs = new Set<string>();
    for (const k of [...this.objects.keys()].sort()) {
      if (!k.startsWith(prefix)) continue;
      const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1;
      if (cut >= 0) { const d = k.slice(0, cut + 1); if (!dirs.has(d)) { dirs.add(d); items.push({ key: d, dir: true }); } } else items.push({ key: k, dir: false });
    }
    const left = items.filter((i) => i.key > after);
    const page = left.slice(0, most), more = left.length > most;
    const contents = page.filter((i) => !i.dir).map((i) => { const o = this.objects.get(i.key)!; return `<Contents><Key>${esc(i.key)}</Key><LastModified>${new Date(o.modified).toISOString()}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`; }).join("");
    const common = page.filter((i) => i.dir).map((i) => `<CommonPrefixes><Prefix>${esc(i.key)}</Prefix></CommonPrefixes>`).join("");
    const token = more ? `<NextContinuationToken>${Buffer.from(page.at(-1)!.key).toString("base64")}</NextContinuationToken>` : "";
    return this.#xml(`<ListBucketResult><Name>${this.bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${most}</MaxKeys><IsTruncated>${more}</IsTruncated>${token}${contents}${common}</ListBucketResult>`);
  }

  readonly fetch = (url: string, init?: RequestInit): Promise<Response> => this.handle(new Request(url, init));

  listen(host = "0.0.0.0"): Promise<Server> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" ? undefined : Buffer.concat(chunks);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== "host" && k !== "connection").map(([k, v]) => [k, String(v)]));
        void this.handle(new Request(`http://${req.headers.host ?? this.url.slice(7)}${req.url}`, { method: req.method, headers, body }))
          .then(async (r) => { res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); })
          .catch(() => res.destroy());
      });
    });
    return new Promise((done) => server.listen(0, host, () => { this.url = `http://localhost:${(server.address() as AddressInfo).port}`; done(server); }));
  }
}
