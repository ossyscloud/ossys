// A stand-in for an S3-compatible bucket, as much of the S3 REST API as CloudFS and Configure use, written to AWS's
// documentation: path-style addressing, every request's Signature Version 4 checked (a wrong key or signature is refused
// as S3 refuses it), ListObjectsV2 with a delimiter and continuation, GetObject with Range, HeadObject, PutObject with
// If-Match / If-None-Match, CopyObject, DeleteObject, DeleteObjects (with its Content-MD5), multipart uploads (completed
// on a condition too), CORS preflights, and modes for what real buckets do: conditional headers refused (as Backblaze
// B2 is reported to) or ignored, a cap reached (403, as B2 says it), a clock that differs, no CORS rule. `handle` answers
// a Request; `listen` serves it over HTTP for the browser test; `touch` and `removeElsewhere` change it as another
// computer would.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { signV4, sha256Hex } from "../../abi/src/s3.ts";

interface Obj { data: Uint8Array; etag: string; modified: number }
interface Upload { key: string; parts: Map<number, Uint8Array> }

const md5hex = (d: Uint8Array) => createHash("md5").update(d).digest("hex");
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&${({ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" } as Record<string, string>)[c]};`);

export class FakeS3 {
  readonly bucket: string;
  readonly keys = new Map<string, string>([["AKIDTEST", "secret/test+key"]]);
  readonly objects = new Map<string, Obj>();
  readonly uploads = new Map<string, Upload>();
  /** Every call ("PUT a/b.txt", "GET ?list"...), for tests to count. */
  readonly calls: string[] = [];
  /** How the bucket takes If-Match / If-None-Match: honoured, refused (501), or passed over. */
  conditional: "yes" | "refuse" | "ignore" = "yes";
  /** Over its cap: every request refused as B2 refuses one (403). */
  capped = false;
  /** Whether it has a CORS rule for the page (without one the browser reads no answer). */
  cors = true;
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

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.cors ? { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "ETag" } : {}), ...extra };
  }
  #xml(body: string, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, { status, headers: this.#headers({ "Content-Type": "application/xml", ...extra }) });
  }
  #error(status: number, code: string, message: string, more = ""): Response {
    return this.#xml(`<Error><Code>${code}</Code><Message>${esc(message)}</Message>${more}<RequestId>1</RequestId></Error>`, status);
  }

  /** The request's signature, checked as S3 checks it: null if it is good, else the refusal. */
  async #check(req: Request, url: URL, body: Uint8Array, query: [string, string][]): Promise<Response | null> {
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
    if (hash !== "UNSIGNED-PAYLOAD" && hash !== await sha256Hex(body)) return this.#error(400, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
    const headers: Record<string, string> = {};
    for (const name of signed!.split(";")) {
      if (name === "host" || name === "x-amz-date" || name === "x-amz-content-sha256") continue;
      const v = req.headers.get(name);
      if (v === null) return this.#error(403, "SignatureDoesNotMatch", "A signed header is missing.");
      headers[name] = v;
    }
    const again = await signV4({ method: req.method, host: url.host, path: url.pathname, query, headers, payloadHash: hash, region: region!, service: "s3", keyId: keyId!, secret, now: when });
    if (/Signature=([0-9a-f]{64})/.exec(again.authorization!)?.[1] !== signature) return this.#error(403, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided. Check your key and signing method.");
    return null;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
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
    const bad = await this.#check(req, url, body, query);
    if (bad) return bad;
    if (this.capped) return this.#error(403, "AccessDenied", "Transaction cap exceeded. Increase the cap in your account settings.");
    if (bucket !== this.bucket) return this.#error(404, "NoSuchBucket", "The specified bucket does not exist");
    const cond = (exists: Obj | undefined): Response | null => {
      const match = req.headers.get("if-match"), none = req.headers.get("if-none-match");
      if (!match && !none) return null;
      if (this.conditional === "refuse") return this.#error(501, "NotImplemented", "A header you provided implies functionality that is not implemented");
      if (this.conditional === "ignore") return null;
      if (none === "*" && exists) return this.#error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
      if (match && (!exists || match.replace(/"/g, "") !== exists.etag)) return exists ? this.#error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold") : this.#error(404, "NoSuchKey", "The specified key does not exist.");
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

  listen(port: number, host = "0.0.0.0"): Promise<Server> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" ? undefined : Buffer.concat(chunks);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== "host" && k !== "connection").map(([k, v]) => [k, String(v)]));
        void this.handle(new Request(`http://${req.headers.host ?? `localhost:${port}`}${req.url}`, { method: req.method, headers, body }))
          .then(async (r) => { res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); })
          .catch(() => res.destroy());
      });
    });
    return new Promise((done) => server.listen(port, host, () => done(server)));
  }
}
