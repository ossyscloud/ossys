// Stand-ins for Google Drive (API v3) and Microsoft Graph's OneDrive, as much of each as CloudFS and the page use,
// written to their documentation: items by id in memory (Drive allowing two of a name in a folder), a list of changes
// by id (Drive's page tokens, Graph's delta links), uploads in one request or a resumable session, Graph's conditional
// writes and deletes (If-Match) and $batch, copies (Graph's as a job with a monitor), the space, and OAuth's
// authorize (straight back with a code) and token endpoints. `handle` answers a Request; `listen` serves it over HTTP
// with CORS, for the browser test. `touch` changes a file as another computer would.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface Item { id: string; name: string; parent: string; folder: boolean; data: Uint8Array; rev: number; modified: string; gone: boolean }

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Range, Content-Range, If-Match, X-Upload-Content-Length, Prefer",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "Location, Range",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

/** What both share: the items, the changes, the tokens, and serving over HTTP. */
abstract class FakeStore {
  /** Where `listen` serves it (`http://localhost:` and a port nobody had). */
  url = "";
  readonly items = new Map<string, Item>();
  /** Ids in the order they changed. */
  readonly changes: string[] = [];
  /** Every call ("GET /drive/v3/files"...), for tests to count. */
  readonly calls: string[] = [];
  down = false;
  /** The account's size and what is used, as its quota says. */
  limit = 2 ** 31;
  #n = 0;
  readonly #tokens = new Set<string>(["good-token"]);
  readonly #refresh = new Set<string>();
  /** The folder that /home is in, by name from the top ("OSSys" for Drive, "Apps/OSSys" for OneDrive). */
  abstract readonly home: string[];
  readonly top = "root";

  constructor() { this.items.set("root", { id: "root", name: "", parent: "", folder: true, data: new Uint8Array(), rev: 0, modified: "", gone: false }); }
  id(): string { return `i${(++this.#n).toString(36)}x${"0".repeat(6)}`; }
  now(): string { return new Date().toISOString().replace(/\.\d+Z$/, ".000Z"); }
  kids(parent: string): Item[] { return [...this.items.values()].filter((i) => i.parent === parent && !i.gone); }
  /** A new item, or a change to one, told as a change. */
  put(i: Item): Item { i.rev += 1; this.items.set(i.id, i); this.changes.push(i.id); return i; }
  make(parent: string, name: string, folder: boolean, data = new Uint8Array(), modified = this.now()): Item {
    return this.put({ id: this.id(), name, parent, folder, data, rev: 0, modified, gone: false });
  }
  /** The item at a path under /home's folder (made, with its folders, when `make`). */
  at(path: string, make = false, folder = false): Item | null {
    let at = this.items.get(this.top)!;
    const parts = [...this.home, ...path.split("/").filter(Boolean)];
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1;
      let next = this.kids(at.id).find((k) => k.name.toLowerCase() === part.toLowerCase());
      if (!next && !make) return null;
      next ??= this.make(at.id, part, !last || folder);
      at = next;
    }
    return at;
  }
  text(path: string): string | undefined { const i = this.at(path); return i && !i.folder ? new TextDecoder().decode(i.data) : undefined; }
  touch(path: string, text: string): void { const i = this.at(path, true)!; i.data = new TextEncoder().encode(text); i.modified = this.now(); this.put(i); }
  removeElsewhere(path: string): void { const i = this.at(path); if (i) { i.gone = true; this.put(i); } }
  used(): number { return [...this.items.values()].filter((i) => !i.gone).reduce((n, i) => n + i.data.length, 0); }
  hash(i: Item): string { return createHash("md5").update(i.data).digest("base64"); }

  json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", ...headers } });
  }
  bytes(data: Uint8Array, range: string | null): Response {
    const r = /bytes=(\d+)-(\d*)/.exec(range ?? "");
    const out = r ? data.slice(Number(r[1]), r[2] ? Number(r[2]) + 1 : undefined) : data;
    return new Response(out as Uint8Array<ArrayBuffer>, { status: r ? 206 : 200, headers: { ...CORS, "Content-Type": "application/octet-stream" } });
  }
  /** OAuth's endpoints (authorize sends straight back with a code; token gives tokens for any code, and for a refresh token it gave), else null. */
  async oauth(req: Request, url: URL): Promise<Response | null> {
    if (/\/(authorize|auth)$/.test(url.pathname)) {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "a-code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return new Response(null, { status: 302, headers: { Location: back.href } });
    }
    if (/\/token$/.test(url.pathname)) {
      const form = new URLSearchParams(await req.text());
      if (form.get("grant_type") === "refresh_token" && !this.#refresh.has(form.get("refresh_token") ?? "")) return this.json({ error: "invalid_grant" }, 400);
      const access = `token-${++this.#n}`, refresh = `refresh-${this.#n}`;
      this.#tokens.add(access);
      this.#refresh.add(refresh);
      return this.json({ access_token: access, expires_in: 3600, token_type: "Bearer", refresh_token: refresh });
    }
    if (/\/revoke$/.test(url.pathname)) return this.json({});
    return null;
  }
  authorised(req: Request): boolean { return this.#tokens.has((req.headers.get("Authorization") ?? "").replace(/^Bearer /, "")); }
  expire(): void { this.#tokens.clear(); }

  abstract handle(req: Request): Promise<Response>;
  readonly fetch = (url: string, init?: RequestInit): Promise<Response> => this.handle(new Request(url, init));

  listen(host = "0.0.0.0"): Promise<Server> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = req.method === "GET" || req.method === "OPTIONS" || req.method === "DELETE" ? undefined : Buffer.concat(chunks);
        void this.handle(new Request(`${this.url}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }))
          .then(async (r) => { res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); })
          .catch(() => res.destroy());
      });
    });
    return new Promise((done) => server.listen(0, host, () => { this.url = `http://localhost:${(server.address() as AddressInfo).port}`; done(server); }));
  }
}

/** Google Drive's API v3, as `https://www.googleapis.com` and its OAuth (every part on one origin). */
export class FakeGDrive extends FakeStore {
  readonly home = ["OSSys"];
  readonly #sessions = new Map<string, { id: string | null; meta: Record<string, unknown>; parts: Uint8Array[]; size: number }>();
  #session = 0;

  raw(i: Item) {
    return { id: i.id, name: i.name, mimeType: i.folder ? "application/vnd.google-apps.folder" : "application/octet-stream", parents: [i.parent], trashed: i.gone, modifiedTime: i.modified, ...(i.folder ? {} : { size: String(i.data.length), md5Checksum: this.hash(i), headRevisionId: `r${i.rev}` }) };
  }
  #write(id: string | null, meta: Record<string, unknown>, data: Uint8Array): Item {
    const i = id ? this.items.get(id)! : this.make((meta.parents as string[])[0]!, String(meta.name), false);
    if (meta.name) i.name = String(meta.name);
    i.data = data;
    i.modified = String(meta.modifiedTime ?? this.now());
    return this.put(i);
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url), q = url.searchParams;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (this.down) throw new TypeError("fetch failed");
    const auth = await this.oauth(req, url);
    if (auth) return auth;
    this.calls.push(`${req.method} ${url.pathname}`);
    if (!this.authorised(req)) return this.json({ error: { code: 401, message: "Invalid Credentials" } }, 401);
    const p = url.pathname, file = /^\/drive\/v3\/files\/([^/]+)(\/copy)?$/.exec(p), upload = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(p);
    const missing = () => this.json({ error: { code: 404, message: "File not found", errors: [{ reason: "notFound" }] } }, 404);
    if (p === "/drive/v3/changes/startPageToken") return this.json({ startPageToken: String(this.changes.length) });
    if (p === "/drive/v3/changes") {
      const from = Number(q.get("pageToken"));
      if (!Number.isInteger(from) || from > this.changes.length) return this.json({ error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid", location: "pageToken" }] } }, 400);
      const ids = [...new Set(this.changes.slice(from))];
      return this.json({ changes: ids.map((id) => { const i = this.items.get(id)!; return { fileId: id, removed: false, file: this.raw(i) }; }), newStartPageToken: String(this.changes.length) });
    }
    if (p === "/drive/v3/about") return this.json(q.get("fields")?.startsWith("user") ? { user: { displayName: "Ann Example", emailAddress: "ann@example.test", permissionId: "123" } } : { storageQuota: { limit: String(this.limit), usage: String(this.used()) } });
    if (p === "/drive/v3/files" && req.method === "GET") {
      const text = q.get("q") ?? "", parents = [...text.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]!), name = /name = '([^']*)'/.exec(text)?.[1];
      const found = [...this.items.values()].filter((i) => !i.gone && i.id !== "root" && parents.includes(i.parent) && (name === undefined || i.name === name) && (!/mimeType =/.test(text) || i.folder));
      return this.json({ files: found.map((i) => this.raw(i)) });
    }
    if (p === "/drive/v3/files" && req.method === "POST") {
      const meta = await req.json() as { name: string; mimeType?: string; parents: string[] };
      return this.json(this.raw(this.make(meta.parents[0]!, meta.name, meta.mimeType === "application/vnd.google-apps.folder")));
    }
    if (file) {
      const i = this.items.get(decodeURIComponent(file[1]!));
      if (!i || (i.gone && req.method !== "GET")) return missing();
      if (file[2]) {
        const meta = await req.json() as { name: string; parents: string[] };
        return this.json(this.raw(this.make(meta.parents[0]!, meta.name, false, i.data.slice(), i.modified)));
      }
      if (req.method === "GET") return q.get("alt") === "media" ? (i.gone ? missing() : this.bytes(i.data, req.headers.get("Range"))) : this.json(this.raw(i));
      if (req.method === "PATCH") {
        const meta = await req.json() as { name?: string; trashed?: boolean };
        if (meta.trashed) i.gone = true;
        if (meta.name) i.name = meta.name;
        if (q.get("addParents")) i.parent = q.get("addParents")!;
        i.rev -= 1; // (Not a new head revision: only a move or the bin.)
        return this.json(this.raw(this.put(i)));
      }
    }
    if (upload) {
      const id = upload[1] ? decodeURIComponent(upload[1]) : null;
      if (id && !this.items.get(id)) return missing();
      if (q.get("uploadType") === "multipart") {
        const body = new Uint8Array(await req.arrayBuffer()), boundary = /boundary=(\S+)/.exec(req.headers.get("Content-Type") ?? "")![1]!;
        const text = new TextDecoder("latin1").decode(body), first = text.indexOf("\r\n\r\n") + 4, end1 = text.indexOf(`\r\n--${boundary}`, first);
        const meta = JSON.parse(new TextDecoder().decode(body.subarray(first, end1))) as Record<string, unknown>;
        const second = text.indexOf("\r\n\r\n", end1) + 4, end2 = text.lastIndexOf(`\r\n--${boundary}--`);
        return this.json(this.raw(this.#write(id, meta, body.slice(second, end2))));
      }
      if (q.get("uploadType") === "resumable") {
        const n = String(++this.#session);
        this.#sessions.set(n, { id, meta: await req.json() as Record<string, unknown>, parts: [], size: Number(req.headers.get("X-Upload-Content-Length")) });
        return this.json({}, 200, { Location: `${url.origin}/upload/session/${n}` });
      }
    }
    const session = /^\/upload\/session\/(\d+)$/.exec(p);
    if (session && req.method === "PUT") {
      const s = this.#sessions.get(session[1]!)!;
      s.parts.push(new Uint8Array(await req.arrayBuffer()));
      const have = s.parts.reduce((n, x) => n + x.length, 0);
      if (have < s.size) return new Response(null, { status: 308, headers: { ...CORS, Range: `bytes=0-${have - 1}` } });
      const data = new Uint8Array(have);
      let at = 0;
      for (const x of s.parts) { data.set(x, at); at += x.length; }
      return this.json(this.raw(this.#write(s.id, s.meta, data)));
    }
    return this.json({ error: { code: 400, message: `unknown call ${req.method} ${p}` } }, 400);
  }
}

/** Microsoft Graph's OneDrive, as `https://graph.microsoft.com/v1.0` (here `<origin>/v1.0`), with its OAuth and its pre-authorised addresses on the same origin. */
export class FakeOneDrive extends FakeStore {
  readonly home = ["Apps", "OSSys"];
  readonly #sessions = new Map<string, { parent: string; name: string; id: string | null; parts: Uint8Array[] }>();
  #job = 0;

  meta(i: Item, origin: string) {
    return {
      id: i.id, name: i.name, eTag: `"{${i.id}},${i.rev}"`, size: i.data.length, lastModifiedDateTime: i.modified,
      parentReference: { id: i.parent, driveId: "drive1" }, ...(i.id === "root" ? { root: {} } : {}),
      ...(i.gone ? { deleted: { state: "deleted" } } : i.folder ? { folder: { childCount: this.kids(i.id).length } } : { file: { hashes: { quickXorHash: this.hash(i) } } }),
      ...(i.folder ? {} : { "@microsoft.graph.downloadUrl": `${origin}/dl/${i.id}` }),
    };
  }
  #write(parent: string, name: string, id: string | null, data: Uint8Array, behaviour: string, ifMatch: string | null): Item | number {
    let i = id ? this.items.get(id) ?? null : this.kids(parent).find((k) => k.name.toLowerCase() === name.toLowerCase()) ?? null;
    if (ifMatch && (!i || `"{${i.id}},${i.rev}"` !== ifMatch)) return 412;
    if (i && !id && behaviour === "fail") return 409;
    if (i && !id && behaviour === "rename") { let n = 1; const dot = name.lastIndexOf("."); while (this.kids(parent).some((k) => k.name.toLowerCase() === (dot > 0 ? `${name.slice(0, dot)} ${n}${name.slice(dot)}` : `${name} ${n}`).toLowerCase())) n++; name = dot > 0 ? `${name.slice(0, dot)} ${n}${name.slice(dot)}` : `${name} ${n}`; i = null; }
    if (i?.folder) return 409;
    i ??= this.make(parent, name, false);
    i.data = data;
    i.modified = this.now();
    return this.put(i);
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url), q = url.searchParams, origin = url.origin;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (this.down) throw new TypeError("fetch failed");
    const auth = await this.oauth(req, url);
    if (auth) return auth;
    const p = decodeURIComponent(url.pathname);
    this.calls.push(`${req.method} ${p.replace(/^\/v1\.0/, "")}`);
    // (Pre-authorised: no token.)
    const dl = /^\/dl\/(.+)$/.exec(p), up = /^\/up\/(\d+)$/.exec(p), mon = /^\/monitor\/(.+)$/.exec(p);
    if (dl) { const i = this.items.get(dl[1]!); return i && !i.gone ? this.bytes(i.data, req.headers.get("Range")) : this.json({ error: { code: "itemNotFound" } }, 404); }
    if (mon) return this.json({ status: "completed", resourceId: mon[1] });
    if (up) {
      const s = this.#sessions.get(up[1]!)!;
      s.parts.push(new Uint8Array(await req.arrayBuffer()));
      const total = Number(/\/(\d+)$/.exec(req.headers.get("Content-Range") ?? "")?.[1]), have = s.parts.reduce((n, x) => n + x.length, 0);
      if (have < total) return this.json({ nextExpectedRanges: [`${have}-`] }, 202);
      const data = new Uint8Array(have);
      let at = 0;
      for (const x of s.parts) { data.set(x, at); at += x.length; }
      const made = this.#write(s.parent, s.name, s.id, data, "replace", null);
      return typeof made === "number" ? this.json({ error: { code: "conflict" } }, made) : this.json(this.meta(made, origin), 201);
    }
    if (!this.authorised(req)) return this.json({ error: { code: "InvalidAuthenticationToken" } }, 401);
    if (p === "/v1.0/$batch") {
      const { requests } = await req.json() as { requests: { id: string; method: string; url: string; headers?: Record<string, string>; body?: unknown }[] };
      const responses = [];
      for (const r of requests) {
        const res = await this.handle(new Request(`${origin}/v1.0${r.url}`, { method: r.method, headers: { ...r.headers, Authorization: req.headers.get("Authorization")! }, ...(r.body ? { body: JSON.stringify(r.body) } : {}) }));
        responses.push({ id: r.id, status: res.status, body: res.status === 204 ? undefined : await res.json() });
      }
      return this.json({ responses });
    }
    if (p === "/v1.0/me/drive") return this.json({ id: "drive1", owner: { user: { displayName: "Ann Example", email: "ann@example.test" } }, quota: { total: this.limit, used: this.used(), remaining: this.limit - this.used() } });
    if (p === "/v1.0/me/drive/root" && req.method === "GET") return this.json(this.meta(this.items.get("root")!, origin));
    if (p === "/v1.0/me/drive/root/delta") {
      const token = q.get("token");
      if (token === "latest") return this.json({ value: [], "@odata.deltaLink": `${origin}/v1.0/me/drive/root/delta?token=${this.changes.length}` });
      const from = Number(token);
      if (!Number.isInteger(from) || from > this.changes.length) return this.json({ error: { code: "resyncRequired" } }, 410);
      const ids = [...new Set(this.changes.slice(from))];
      return this.json({ value: ids.map((id) => this.meta(this.items.get(id)!, origin)), "@odata.deltaLink": `${origin}/v1.0/me/drive/root/delta?token=${this.changes.length}` });
    }
    // /me/drive/items/{id}, its children, its content, by a path from it (items/{id}:/a/b:/content), copy, createUploadSession.
    const m = /^\/v1\.0\/me\/drive\/items\/([^/:]+)(?::\/(.+?)(?::)?)?(\/children|\/content|\/copy|\/createUploadSession)?$/.exec(p);
    if (!m) return this.json({ error: { code: "invalidRequest", message: `unknown call ${req.method} ${p}` } }, 400);
    const base = this.items.get(m[1]!), rest = m[2], what = m[3] ?? "";
    const named = rest ? (base ? this.kids(base.id).find((k) => k.name.toLowerCase() === rest.toLowerCase()) : undefined) : base && !base.gone ? base : undefined;
    const missing = () => this.json({ error: { code: "itemNotFound" } }, 404);
    if (what === "/children" && req.method === "GET") return named ? this.json({ value: this.kids(named.id).map((k) => this.meta(k, origin)) }) : missing();
    if (what === "/children" && req.method === "POST") {
      if (!named) return missing();
      const b = await req.json() as { name: string };
      if (this.kids(named.id).some((k) => k.name.toLowerCase() === b.name.toLowerCase())) return this.json({ error: { code: "nameAlreadyExists" } }, 409);
      return this.json(this.meta(this.make(named.id, b.name, true), origin), 201);
    }
    if (what === "/content" && req.method === "PUT") {
      const data = new Uint8Array(await req.arrayBuffer());
      if (!base) return missing();
      const made = rest ? this.#write(base.id, rest, null, data, q.get("@microsoft.graph.conflictBehavior") ?? "replace", req.headers.get("If-Match")) : this.#write(base.parent, base.name, base.id, data, "replace", req.headers.get("If-Match"));
      return typeof made === "number" ? this.json({ error: { code: made === 412 ? "preconditionFailed" : "nameAlreadyExists" } }, made) : this.json(this.meta(made, origin), 201);
    }
    if (what === "/createUploadSession") {
      if (!base) return missing();
      const n = String(++this.#job);
      this.#sessions.set(n, rest ? { parent: base.id, name: rest, id: null, parts: [] } : { parent: base.parent, name: base.name, id: base.id, parts: [] });
      return this.json({ uploadUrl: `${origin}/up/${n}` });
    }
    if (what === "/copy") {
      if (!named) return missing();
      const b = await req.json() as { name: string; parentReference: { id: string } };
      if (this.kids(b.parentReference.id).some((k) => k.name.toLowerCase() === b.name.toLowerCase())) return this.json({ error: { code: "nameAlreadyExists" } }, 409);
      const made = this.make(b.parentReference.id, b.name, false, named.data.slice(), named.modified);
      return new Response(null, { status: 202, headers: { ...CORS, Location: `${origin}/monitor/${made.id}` } });
    }
    if (!named) return missing();
    if (req.method === "GET") {
      // (The contents' address is left out of a $select, named there or not.)
      const { "@microsoft.graph.downloadUrl": address, ...rest } = this.meta(named, origin);
      return this.json(q.has("$select") || !address ? rest : { ...rest, "@microsoft.graph.downloadUrl": address });
    }
    if (req.method === "DELETE") {
      const ifMatch = req.headers.get("If-Match");
      if (ifMatch && `"{${named.id}},${named.rev}"` !== ifMatch) return this.json({ error: { code: "preconditionFailed" } }, 412);
      const drop = (i: Item) => { i.gone = true; this.put(i); for (const k of this.kids(i.id)) drop(k); };
      drop(named);
      return this.json(null, 204);
    }
    if (req.method === "PATCH") {
      const b = await req.json() as { name?: string; parentReference?: { id: string } };
      const to = b.parentReference?.id ?? named.parent, name = b.name ?? named.name;
      if (this.kids(to).some((k) => k !== named && k.name.toLowerCase() === name.toLowerCase())) return this.json({ error: { code: "nameAlreadyExists" } }, 409);
      Object.assign(named, { parent: to, name });
      return this.json(this.meta(this.put(named), origin));
    }
    return this.json({ error: { code: "invalidRequest" } }, 400);
  }
}
