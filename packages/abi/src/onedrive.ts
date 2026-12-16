// OneDrive (Microsoft 365: a work or school account's OneDrive, or a personal Microsoft account's), as the user's
// storage: Microsoft Graph's drive items as a CloudProvider, and how the page connects it.
//
// /home is the folder Apps/OSSys of the user's OneDrive, made by OSSys at its first connection (its files are the
// user's own, seen and changed in OneDrive's pages too). The scope is `Files.ReadWrite` (the user's own files), which a
// user may grant without an administrator in most organisations; Graph's app-folder scope would be narrower, but delta
// (the list of changes) is had only from the top of a drive, which that scope cannot see.
//
// Graph names items by id: IdIndex (cloud-ids.ts) keeps which id each path is. The listing is had folder by folder,
// twenty folders to a request ($batch), after the newest delta link, which is the cursor; afterwards that link brings
// what changed anywhere in the drive since, by id, and what is not under /home's folder is passed over. Graph has no
// longpoll for a browser, so CloudFS looks before use, and every POLL_MS. Writes are conditional on the eTag (If-Match),
// small files in one request and larger ones by an upload session in pieces; deletes too, twenty to a $batch. A file's
// bytes come from the address Graph gives for them (no token), asked for with its metadata, which says the revision.
// Copies are Graph's own, answered when its job is done. The space: the drive's quota.
import { callApi, CloudError, tokenCall, bodyOf, type CallContext, type CloudEndpoints, type CloudEntry, type CloudOAuth, type CloudPage, type CloudProvider, type CloudSpace, type CloudWriteMode, type Fetch } from "./cloud-provider.ts";
import { dirOf, IdIndex, type IdChange, type IdItem } from "./cloud-ids.ts";

export const ONEDRIVE: CloudEndpoints = { authorize: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize", api: "https://graph.microsoft.com/v1.0", token: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token" };
export const ONEDRIVE_SCOPE = "Files.ReadWrite offline_access";
/** /home's folder, from the top of the drive. */
export const ONEDRIVE_FOLDER = ["Apps", "OSSys"];

const SELECT = "id,name,eTag,size,file,folder,parentReference,lastModifiedDateTime,fileSystemInfo,deleted,root";
/** Files up to this go in one request; larger ones by an upload session in PIECE pieces (a multiple of 320 KiB). */
const SMALL = 4 * 1024 * 1024;
const PIECE = 10 * 1024 * 1024;
/** Requests in one $batch (Graph's most). */
const BATCH = 20;

type Raw = {
  id: string; name?: string; eTag?: string; size?: number; root?: unknown; deleted?: unknown; folder?: unknown;
  file?: { hashes?: { quickXorHash?: string; sha256Hash?: string; sha1Hash?: string } };
  parentReference?: { id?: string; driveId?: string }; lastModifiedDateTime?: string; fileSystemInfo?: { lastModifiedDateTime?: string };
  "@microsoft.graph.downloadUrl"?: string;
};

/** Graph's error as Dropbox's words (what CloudFS reads). */
function why(status: number, body: Record<string, unknown>): string {
  const e = body.error as { code?: string; message?: string } | undefined, code = e?.code ?? "";
  if (status === 404 || code === "itemNotFound") return "path/not_found";
  if (status === 409 || status === 412 || code === "nameAlreadyExists") return "path/conflict/file";
  if (status === 410 || /resync/i.test(code)) return "reset";
  if (status === 507 || code === "quotaLimitReached") return "path/insufficient_space";
  if (status === 403 || code === "accessDenied") return "no_write_permission";
  if (status === 400 && /name/i.test(`${code} ${e?.message ?? ""}`)) return "path/disallowed_name";
  return e?.message ? `${code || status}: ${e.message}` : "";
}

export class OneDrive implements CloudProvider {
  readonly name = "OneDrive";
  readonly can = { longpoll: false, batch: false, copy: true };
  readonly ignored: ReadonlySet<string> = new Set(["desktop.ini", ".lock"]);
  readonly #c: CallContext;
  readonly #e: CloudEndpoints;
  readonly #ids = new IdIndex();
  #drive = "";
  readonly #making = new Map<string, Promise<string>>();

  constructor(fetch: Fetch, endpoints: CloudEndpoints, token: (stale?: string) => Promise<string>, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))) {
    this.#c = { fetch: (url, init) => fetch(url, init), token, sleep, who: this.name };
    this.#e = endpoints;
  }

  /** A call to Graph; `url` within it, or an address it gave (a next page's, a delta link): only Graph's own get the token. */
  async #call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}, ok?: (s: number) => boolean): Promise<Response> {
    const at = url.startsWith("/") ? `${this.#e.api}${url}` : url;
    if (!at.startsWith(`${this.#e.api}/`)) throw new CloudError("call", "an address not Graph's", 0, this.name);
    return callApi(this.#c, at, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, why, ok ? { ok } : {});
  }
  async #json<T>(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const res = await this.#call(method, url, body, headers);
    return (res.status === 204 ? {} : await res.json()) as T;
  }

  #item(r: Raw, parent?: string): IdItem | null {
    if (r.deleted || r.root || (!r.file && !r.folder)) return null;
    const p = parent ?? r.parentReference?.id;
    if (!p || !r.name) return null;
    const modified = Date.parse(r.fileSystemInfo?.lastModifiedDateTime ?? r.lastModifiedDateTime ?? "");
    const h = r.file?.hashes;
    return {
      id: r.id, parent: p, name: r.name, folder: !!r.folder,
      ...(r.file ? { rev: r.eTag ?? "", size: r.size ?? 0, ...(h?.quickXorHash ?? h?.sha256Hash ?? h?.sha1Hash ? { hash: h.quickXorHash ?? h.sha256Hash ?? h.sha1Hash } : {}) } : {}),
      ...(Number.isFinite(modified) ? { modified } : {}),
    };
  }
  #entry(id: string): CloudEntry {
    const p = this.#ids.pathOf(id);
    if (p === null) throw new CloudError("call", "path/not_found", 404, this.name);
    return this.#ids.entryOf(id, p);
  }
  #id(path: string): string {
    const id = this.#ids.idOf(path);
    if (!id || (id === this.#ids.root && path !== "")) throw new CloudError("call", "path/not_found", 404, this.name);
    return id;
  }
  #taken(e: unknown): boolean { return e instanceof CloudError && e.kind === "call" && /conflict/.test(e.summary); }

  /** /home's folder (Apps/OSSys from the top of the drive), made if it is not there. */
  async #root(): Promise<string> {
    let at = await this.#json<Raw>("GET", `/me/drive/root?$select=id,parentReference`);
    for (const name of ONEDRIVE_FOLDER) {
      try {
        at = await this.#json<Raw>("POST", `/me/drive/items/${at.id}/children`, { name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" });
      } catch (e) {
        if (!this.#taken(e)) throw e;
        at = await this.#json<Raw>("GET", `/me/drive/items/${at.id}:/${encodeURIComponent(name)}?$select=id,folder,parentReference`);
      }
    }
    this.#drive = at.parentReference?.driveId ?? this.#drive;
    return at.id;
  }

  /** The items of these folders and every folder under them, into the index: twenty folders to a $batch. */
  async #listUnder(folders: string[]): Promise<void> {
    for (let queue = [...folders]; queue.length;) {
      const some = queue.splice(0, BATCH);
      const r = await this.#json<{ responses?: { id: string; status: number; body?: { value?: Raw[]; "@odata.nextLink"?: string } }[] }>("POST", "/$batch", {
        requests: some.map((id, i) => ({ id: String(i), method: "GET", url: `/me/drive/items/${id}/children?$select=${SELECT}&$top=999` })),
      });
      for (const res of r.responses ?? []) {
        const parent = some[Number(res.id)]!;
        if (res.status === 404) continue;
        if (res.status !== 200) throw new CloudError(res.status === 429 ? "busy" : "call", `listing a folder: HTTP ${res.status}`, res.status, this.name);
        for (let page = res.body; page;) {
          for (const raw of page.value ?? []) {
            const it = this.#item(raw, parent);
            if (!it) continue;
            this.#ids.set(it);
            if (it.folder) queue.push(it.id);
          }
          page = page["@odata.nextLink"] ? await this.#json<{ value?: Raw[]; "@odata.nextLink"?: string }>("GET", page["@odata.nextLink"]) : undefined;
        }
      }
    }
  }

  async listAll(path = ""): Promise<CloudPage> {
    if (path !== "") {
      const id = this.#ids.idOf(path);
      if (id) await this.#listUnder([id]);
      return { entries: id ? this.#ids.under(id).map((u) => this.#entry(u)) : [], cursor: "", more: false };
    }
    // The cursor first (the newest delta link): what changes while the folders are listed comes again after.
    const latest = await this.#json<{ "@odata.deltaLink"?: string }>("GET", "/me/drive/root/delta?token=latest");
    this.#ids.reset(await this.#root());
    await this.#listUnder([this.#ids.root]);
    return { entries: this.#ids.entries(), cursor: latest["@odata.deltaLink"] ?? "", more: false };
  }

  async listMore(cursor: string): Promise<CloudPage> {
    if (!this.#ids.root || !cursor) throw new CloudError("call", "reset", 0, this.name);
    const r = await this.#json<{ value?: Raw[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string }>("GET", cursor);
    const changes: IdChange[] = (r.value ?? []).map((raw) => this.#item(raw) ?? { id: raw.id, removed: true as const });
    if ((r.value ?? []).some((raw) => raw.id === this.#ids.root && raw.deleted)) throw new CloudError("call", "reset", 0, this.name);
    const { entries, arrived } = this.#ids.apply(changes);
    if (arrived.length) {
      await this.#listUnder(arrived);
      for (const id of arrived) for (const u of this.#ids.under(id)) entries.push(this.#entry(u));
    }
    const next = r["@odata.nextLink"] ?? r["@odata.deltaLink"] ?? cursor;
    return { entries, cursor: next, more: r["@odata.nextLink"] !== undefined };
  }

  /**
   * A file's metadata now, and the address its bytes are at. All its properties are asked for: the address is an
   * annotation, which a $select can leave out of the answer even where it names it. Should it be missing all the same,
   * it is asked for by itself, as Graph's documentation has it.
   */
  async #meta(id: string): Promise<{ m: Raw; url: string }> {
    const m = await this.#json<Raw>("GET", `/me/drive/items/${id}`);
    const url = m["@microsoft.graph.downloadUrl"] ?? (await this.#json<Raw>("GET", `/me/drive/items/${id}?select=id,@microsoft.graph.downloadUrl`))["@microsoft.graph.downloadUrl"];
    // (Not "not found": the file is there.)
    if (!url) throw new CloudError("call", "OneDrive gave no address for the file's contents", 0, this.name);
    return { m, url };
  }
  async #bytes(url: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<Uint8Array> {
    const range: Record<string, string> = start !== undefined ? { Range: `bytes=${start}-${end !== undefined ? end - 1 : ""}` } : {};
    return bodyOf(await callApi(this.#c, url, { method: "GET", headers: range }, why, { bare: true }), got);
  }
  async download(path: string, start?: number, end?: number): Promise<Uint8Array> {
    const { url } = await this.#meta(this.#id(path));
    return this.#bytes(url, start, end);
  }
  async downloadWith(path: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array; entry: CloudEntry | null }> {
    const id = this.#id(path), { m, url } = await this.#meta(id);
    const data = await this.#bytes(url, start, end, got);
    const it = this.#item(m, this.#ids.item(id)?.parent);
    if (!it || it.folder) return { data, entry: null };
    return { data, entry: { tag: "file", path, name: path.slice(path.lastIndexOf("/") + 1), rev: it.rev ?? "", size: it.size ?? data.length, ...(it.hash ? { hash: it.hash } : {}), ...(it.modified !== undefined ? { modified: it.modified } : {}) } };
  }

  /** The folder at `path`, made (with those above it) if it is not there: its id. */
  #folder(path: string): Promise<string> {
    if (path === "") return Promise.resolve(this.#ids.root);
    const id = this.#ids.idOf(path);
    if (id) {
      if (!this.#ids.item(id)?.folder) return Promise.reject(new CloudError("call", "path/conflict/file", 409, this.name));
      return Promise.resolve(id);
    }
    const key = path.toLowerCase();
    let making = this.#making.get(key);
    if (!making) {
      making = (async () => {
        const parent = await this.#folder(dirOf(path)), name = path.slice(path.lastIndexOf("/") + 1);
        let raw: Raw;
        try { raw = await this.#json<Raw>("POST", `/me/drive/items/${parent}/children?$select=${SELECT}`, { name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }); } catch (e) {
          // (Made meanwhile elsewhere: that one.)
          if (!this.#taken(e)) throw e;
          raw = await this.#json<Raw>("GET", `/me/drive/items/${parent}:/${encodeURIComponent(name)}?$select=${SELECT}`);
          if (!raw.folder) throw new CloudError("call", "path/conflict/file", 409, this.name);
        }
        this.#ids.set(this.#item(raw, parent)!);
        return raw.id;
      })().finally(() => this.#making.delete(key));
      this.#making.set(key, making);
    }
    return making;
  }

  async upload(path: string, data: Uint8Array, mode: CloudWriteMode, modified: number, autorename = false, sent?: (bytes: number) => void): Promise<CloudEntry> {
    const parent = await this.#folder(dirOf(path)), name = path.slice(path.lastIndexOf("/") + 1);
    const id = this.#ids.idOf(path);
    if (id && this.#ids.item(id)?.folder) throw new CloudError("call", "path/conflict/folder", 409, this.name);
    if (typeof mode === "object" && !id) throw new CloudError("call", "path/conflict/file", 409, this.name);
    const behaviour = mode === "add" ? (autorename ? "rename" : "fail") : "replace";
    // (An update goes to the item, on its eTag; anything else by name in its folder.)
    const at = typeof mode === "object" ? `/me/drive/items/${id}` : `/me/drive/items/${parent}:/${encodeURIComponent(name)}:`;
    const cond: Record<string, string> = typeof mode === "object" ? { "If-Match": mode.update } : {};
    let raw: Raw;
    if (data.length <= SMALL) {
      const res = await callApi(this.#c, `${this.#e.api}${at}/content?@microsoft.graph.conflictBehavior=${behaviour}&$select=${SELECT}`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream", ...cond }, body: data as Uint8Array<ArrayBuffer>,
      }, why);
      raw = await res.json() as Raw;
    } else raw = await this.#session(at, cond, behaviour, modified, data, sent);
    const it = this.#item(raw, parent);
    if (!it) throw new CloudError("call", "the file was not kept", 0, this.name);
    this.#ids.set(it);
    return this.#entry(it.id);
  }

  /** An upload session: its address (which carries its own authority: no token), then the bytes in pieces. */
  async #session(at: string, cond: Record<string, string>, behaviour: string, modified: number, data: Uint8Array, sent?: (bytes: number) => void): Promise<Raw> {
    const s = await this.#json<{ uploadUrl?: string }>("POST", `${at}/createUploadSession`, {
      item: { "@microsoft.graph.conflictBehavior": behaviour, fileSystemInfo: { lastModifiedDateTime: new Date(Math.max(0, modified)).toISOString() } },
    }, cond);
    if (!s.uploadUrl) throw new CloudError("call", "no upload session was given", 0, this.name);
    for (let at2 = 0; ;) {
      const end = Math.min(data.length, at2 + PIECE);
      const res = await callApi(this.#c, s.uploadUrl, { method: "PUT", headers: { "Content-Range": `bytes ${at2}-${end - 1}/${data.length}` }, body: data.subarray(at2, end) as Uint8Array<ArrayBuffer> }, why, { bare: true });
      if (res.status !== 202) return await res.json() as Raw;
      const said = await res.json().catch(() => ({})) as { nextExpectedRanges?: string[] };
      const next = Number(/^(\d+)-/.exec(said.nextExpectedRanges?.[0] ?? "")?.[1] ?? end);
      at2 = Number.isFinite(next) ? next : end;
      sent?.(at2);
    }
  }

  async createFolder(path: string): Promise<CloudEntry> {
    if (this.#ids.idOf(path)) throw new CloudError("call", "path/conflict/folder", 409, this.name);
    return this.#entry(await this.#folder(path));
  }

  async metadata(path: string): Promise<CloudEntry | null> {
    const id = this.#ids.idOf(path);
    if (!id) return null;
    try {
      const it = this.#item(await this.#json<Raw>("GET", `/me/drive/items/${id}?$select=${SELECT}`), this.#ids.item(id)?.parent);
      if (!it) { this.#ids.delete(id); return null; }
      this.#ids.set(it);
      return this.#entry(id);
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && e.status === 404) { this.#ids.delete(id); return null; }
      throw e;
    }
  }

  async remove(path: string, rev?: string | null): Promise<void> {
    const [why1] = await this.removeBatch([{ path, ...(rev ? { rev } : {}) }]);
    if (why1) throw new CloudError("call", why1, 0, this.name);
  }

  /** Into the recycle bin, twenty to a $batch; a file only on its eTag (If-Match), when given. */
  async removeBatch(entries: { path: string; rev?: string | null }[]): Promise<(string | null)[]> {
    const out: (string | null)[] = entries.map(() => "path_lookup/not_found");
    const ids = entries.map((e) => this.#ids.idOf(e.path));
    for (let i = 0; i < entries.length; i += BATCH) {
      const some = entries.slice(i, i + BATCH).map((e, n) => ({ e, n: i + n, id: ids[i + n] })).filter((x) => x.id && x.id !== this.#ids.root);
      if (!some.length) continue;
      const r = await this.#json<{ responses?: { id: string; status: number }[] }>("POST", "/$batch", {
        requests: some.map((x) => ({ id: String(x.n), method: "DELETE", url: `/me/drive/items/${x.id}`, ...(x.e.rev ? { headers: { "If-Match": x.e.rev } } : {}) })),
      });
      for (const res of r.responses ?? []) {
        const n = Number(res.id), id = ids[n]!;
        if (res.status === 204 || res.status === 200) { out[n] = null; this.#ids.delete(id); }
        else if (res.status === 404) { out[n] = "path_lookup/not_found"; this.#ids.delete(id); }
        else if (res.status === 412) out[n] = "path_write/conflict";
        else if (res.status === 429 || res.status === 503) out[n] = "too_many_write_operations";
        else out[n] = `HTTP ${res.status}`;
      }
    }
    return out;
  }

  async move(from: string, to: string): Promise<CloudEntry> {
    const id = this.#id(from);
    if (this.#ids.idOf(to)) throw new CloudError("call", "to/conflict/file", 409, this.name);
    const parent = await this.#folder(dirOf(to));
    let raw: Raw;
    try {
      raw = await this.#json<Raw>("PATCH", `/me/drive/items/${id}?@microsoft.graph.conflictBehavior=fail&$select=${SELECT}`, { name: to.slice(to.lastIndexOf("/") + 1), parentReference: { id: parent } });
    } catch (e) { throw this.#taken(e) ? new CloudError("call", "to/conflict/file", 409, this.name) : e; }
    const it = this.#item(raw, parent);
    if (!it) throw new CloudError("call", "path/not_found", 404, this.name);
    this.#ids.set(it);
    return this.#entry(id);
  }

  /** Graph's own copy: a job it runs, whose monitor (an address of its own, no token) says when the copy is made. */
  async copy(from: string, to: string): Promise<CloudEntry> {
    const id = this.#id(from);
    if (this.#ids.idOf(to)) throw new CloudError("call", "to/conflict/file", 409, this.name);
    const parent = await this.#folder(dirOf(to));
    const res = await this.#call("POST", `/me/drive/items/${id}/copy?@microsoft.graph.conflictBehavior=fail`, { parentReference: { ...(this.#drive ? { driveId: this.#drive } : {}), id: parent }, name: to.slice(to.lastIndexOf("/") + 1) }, {}, (s) => s === 202);
    const monitor = res.headers.get("Location");
    if (!monitor) throw new CloudError("call", "no copy job was given", 0, this.name);
    const name = to.slice(to.lastIndexOf("/") + 1);
    for (let wait = 100, waited = 0; waited <= 120_000; wait = Math.min(wait * 2, 2000)) {
      // (The monitor is an address of Graph's job service, no token; done, it may send on to the item, which wants
      // one: the copy is then looked for by its name.)
      const s = await callApi(this.#c, monitor, { method: "GET" }, why, { bare: true, ok: (x) => x === 202 }).then((r) => r.json(), () => ({ status: "completed" })).catch(() => ({ status: "completed" })) as { status?: string };
      if (s.status === "failed") break;
      if (s.status === "completed") {
        const raw = await this.#json<Raw>("GET", `/me/drive/items/${parent}:/${encodeURIComponent(name)}?$select=${SELECT}`).catch(() => null);
        const it = raw ? this.#item(raw, parent) : null;
        if (!it || it.folder) break;
        this.#ids.set(it);
        return this.#entry(it.id);
      }
      await this.#c.sleep(wait);
      waited += wait;
    }
    throw new CloudError("call", "the copy was not made", 0, this.name);
  }

  /** The drive's quota: its total, what is used, and what remains. */
  async space(): Promise<CloudSpace> {
    const q = (await this.#json<{ quota?: { total?: number; used?: number; remaining?: number } }>("GET", "/me/drive?$select=quota")).quota ?? {};
    const used = Math.max(0, q.used ?? 0), total = Math.max(0, q.total ?? 0);
    return total > 0 ? { used, free: Math.max(0, q.remaining ?? total - used), total, team: false } : { used, free: 0, total: 0, team: false };
  }

  saved(): unknown { return { ...this.#ids.saved(), drive: this.#drive }; }
  restore(state: unknown): void { if (this.#ids.restore(state)) this.#drive = String((state as { drive?: unknown }).drive ?? ""); }
}

/** The authorize and token addresses for a tenant ("common": work, school and personal accounts alike). */
const forTenant = (url: string, tenant?: string) => url.replace("{tenant}", encodeURIComponent(tenant || "common"));

/** Connecting OneDrive: Microsoft's own page, a code with PKCE, as a single-page application (no secret). */
export const onedriveOAuth: CloudOAuth = {
  authorizeUrl(e, client, redirect, challenge, state) {
    // (The account is always asked for: a browser signed in to a work account would otherwise use that one, unasked.)
    const q = new URLSearchParams({ client_id: client.id, redirect_uri: redirect, response_type: "code", response_mode: "query", scope: client.scope ?? ONEDRIVE_SCOPE, code_challenge: challenge, code_challenge_method: "S256", state, prompt: "select_account" });
    return `${forTenant(e.authorize, client.tenant)}?${q}`;
  },
  exchange(fetch, e, client, code, verifier, redirect) {
    return tokenCall(fetch, forTenant(e.token!, client.tenant), { code, grant_type: "authorization_code", code_verifier: verifier, client_id: client.id, redirect_uri: redirect, scope: client.scope ?? ONEDRIVE_SCOPE }, "OneDrive");
  },
  refresh(fetch, e, client, refresh) {
    return tokenCall(fetch, forTenant(e.token!, client.tenant), { grant_type: "refresh_token", refresh_token: refresh, client_id: client.id, scope: client.scope ?? ONEDRIVE_SCOPE }, "OneDrive");
  },
  // (Microsoft has no way for a single-page application to revoke one token: it is forgotten here.)
  async revoke() {},
  async whoIs(fetch, e, access) {
    try {
      const r = await fetch(`${e.api}/me/drive?$select=id,owner`, { headers: { Authorization: `Bearer ${access}` } });
      const d = await r.json() as { id?: string; owner?: { user?: { displayName?: string; email?: string } } };
      const u = d.owner?.user ?? {};
      return { account: d.id ? `onedrive:${d.id}` : "", name: [u.displayName, u.email ? `<${u.email}>` : ""].filter(Boolean).join(" ") };
    } catch { return { account: "", name: "" }; }
  },
};
