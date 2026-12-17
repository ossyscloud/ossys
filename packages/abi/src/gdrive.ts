// Google Drive, as the user's storage: Drive's API (v3) as a CloudProvider, and how the page connects it.
//
// /home is a folder "OSSys" at the top of the user's My Drive, made by OSSys at its first connection. With the scope
// `drive.file` (the default) OSSys sees only what it made itself (in any browser): files put in that folder from
// Drive's own pages, or by another application, are not seen. With `drive` (configuration) it sees all of them.
// Google's own documents (Docs, Sheets...) have no bytes to read and are not shown; nor are shortcuts.
//
// Drive names files by id, and allows two of one name in a folder: IdIndex (cloud-ids.ts) keeps which id each path is.
// The listing is had folder by folder (many folders to a query), after a start page token of the changes, which is the
// cursor; afterwards `changes.list` from it brings what changed, by id. Drive has no longpoll for a browser (its pushes go
// to a server's address), so CloudFS looks before use as it did for Dropbox before its longpoll, and every POLL_MS.
// Writes: small files in one request with their metadata (multipart), larger ones by a resumable session in pieces.
// Drive has no conditional write: a write on a revision first asks for the file's head revision (one small request) and
// is refused as a conflict if it is not the one the change was made from; a delete likewise. Deleting puts a file in
// Drive's bin (as Dropbox keeps a deleted file for a while). The space: `about.storageQuota`.
import { callApi, CloudError, tokenCall, bodyOf, type CallContext, type CloudEndpoints, type CloudEntry, type CloudOAuth, type CloudPage, type CloudProvider, type CloudSpace, type CloudWriteMode, type Fetch } from "./cloud-provider.ts";
import { dirOf, IdIndex, type IdChange, type IdItem } from "./cloud-ids.ts";

export const GDRIVE: CloudEndpoints = { authorize: "https://accounts.google.com/o/oauth2/v2/auth", api: "https://www.googleapis.com", token: "https://oauth2.googleapis.com/token", revoke: "https://oauth2.googleapis.com/revoke" };
/** The scopes: OSSys's own files only (the default), or the whole Drive. */
export const GDRIVE_SCOPES = { file: "https://www.googleapis.com/auth/drive.file", drive: "https://www.googleapis.com/auth/drive" } as const;
/** /home's folder, at the top of My Drive. */
export const GDRIVE_FOLDER = "OSSys";

const FOLDER = "application/vnd.google-apps.folder";
const FIELDS = "id,name,mimeType,parents,size,md5Checksum,headRevisionId,modifiedTime,trashed";
/** Files up to this go in one request with their metadata; larger ones by a resumable session in PIECE pieces (a multiple of 256 KiB). */
const SMALL = 5 * 1024 * 1024;
const PIECE = 8 * 1024 * 1024;
/** Folders asked for in one query of the listing. */
const PARENTS_AT_ONCE = 30;
/** Deletes (and their questions) at once. */
const DELETES_AT_ONCE = 4;

type Raw = { id: string; name: string; mimeType?: string; parents?: string[]; size?: string; md5Checksum?: string; headRevisionId?: string; modifiedTime?: string; trashed?: boolean };

/** A folder Drive will not put in its bin for something in it, or in the bin from it, that OSSys may not touch. */
const HIDDEN_CHILD = "no_write_permission: it holds, or Drive's bin holds from it, something OSSys may not see; emptying Drive's bin may let it go";

/** Drive's error as Dropbox's words (what CloudFS reads). */
function why(status: number, body: Record<string, unknown>): string {
  const e = body.error as { message?: string; errors?: { reason?: string }[] } | undefined;
  const reason = e?.errors?.[0]?.reason ?? "";
  if (status === 404) return "path/not_found";
  if (reason === "storageQuotaExceeded" || reason === "quotaExceeded") return "path/insufficient_space";
  if (reason === "appNotAuthorizedToChild") return HIDDEN_CHILD;
  if (status === 403 && /insufficient|forbidden|cannot/i.test(reason)) return "no_write_permission";
  if (status === 400 && /pageToken|invalid.*token/i.test(`${reason} ${e?.message ?? ""}`)) return "reset";
  return e?.message ? `${reason || status}: ${e.message}` : "";
}
const rateLimited = (status: number, body: Record<string, unknown>) =>
  status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(JSON.stringify(body.error ?? ""));

export class GoogleDrive implements CloudProvider {
  readonly name = "Google Drive";
  readonly can = { longpoll: false, batch: false, copy: true };
  readonly ignored: ReadonlySet<string> = new Set();
  readonly #c: CallContext;
  readonly #e: CloudEndpoints;
  readonly #ids = new IdIndex();
  /** Folders being made, by path (in lower case): one making each, however many saves want it. */
  readonly #making = new Map<string, Promise<string>>();

  constructor(fetch: Fetch, endpoints: CloudEndpoints, token: (stale?: string) => Promise<string>, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))) {
    this.#c = { fetch: (url, init) => fetch(url, init), token, sleep, who: this.name };
    this.#e = endpoints;
  }

  async #json<T>(method: string, path: string, body?: unknown, query: Record<string, string> = {}): Promise<T> {
    const q = new URLSearchParams(query).toString();
    const res = await callApi(this.#c, `${this.#e.api}${path}${q ? `?${q}` : ""}`, {
      method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    }, why, { busy: rateLimited });
    return (res.status === 204 ? {} : await res.json()) as T;
  }

  /** A Drive file as an item of the index (null: not one shown: trashed, a Google document, a shortcut). */
  #item(r: Raw): IdItem | null {
    if (r.trashed) return null;
    const folder = r.mimeType === FOLDER;
    if (!folder && r.mimeType?.startsWith("application/vnd.google-apps.")) return null;
    const parent = r.parents?.[0];
    if (!parent) return null;
    return {
      id: r.id, parent, name: r.name, folder,
      ...(!folder ? { rev: r.headRevisionId ?? "", size: Number(r.size ?? 0), ...(r.md5Checksum ? { hash: r.md5Checksum } : {}) } : {}),
      ...(r.modifiedTime ? { modified: Date.parse(r.modifiedTime) } : {}),
    };
  }
  #entry(id: string): CloudEntry {
    const p = this.#ids.pathOf(id);
    if (p === null) throw new CloudError("call", "path/not_found", 404, this.name);
    return this.#ids.entryOf(id, p);
  }
  #id(path: string): string {
    const id = this.#ids.idOf(path);
    if (!id || id === this.#ids.root && path !== "") throw new CloudError("call", "path/not_found", 404, this.name);
    return id;
  }

  /** /home's folder: the oldest "OSSys" at the top of My Drive that OSSys can see, or one made now. */
  async #root(): Promise<string> {
    const r = await this.#json<{ files?: Raw[] }>("GET", "/drive/v3/files", undefined, {
      q: `name = '${GDRIVE_FOLDER}' and 'root' in parents and mimeType = '${FOLDER}' and trashed = false`, orderBy: "createdTime", pageSize: "1", fields: "files(id)", spaces: "drive",
    });
    if (r.files?.[0]) return r.files[0].id;
    return (await this.#json<Raw>("POST", "/drive/v3/files", { name: GDRIVE_FOLDER, mimeType: FOLDER, parents: ["root"] }, { fields: "id" })).id;
  }

  /** The files of these folders and of every folder under them, into the index. */
  async #listUnder(folders: string[]): Promise<void> {
    for (let queue = [...folders]; queue.length;) {
      const some = queue.splice(0, PARENTS_AT_ONCE);
      const q = `(${some.map((id) => `'${id}' in parents`).join(" or ")}) and trashed = false`;
      for (let page: string | undefined = ""; page !== undefined;) {
        const r: { files?: Raw[]; nextPageToken?: string } = await this.#json("GET", "/drive/v3/files", undefined, {
          q, pageSize: "1000", fields: `nextPageToken,files(${FIELDS})`, spaces: "drive", ...(page ? { pageToken: page } : {}),
        });
        for (const raw of r.files ?? []) {
          const it = this.#item(raw);
          if (!it) continue;
          // (A file in several folders is shown in the one it was listed under.)
          if (!some.includes(it.parent)) it.parent = raw.parents!.find((p) => some.includes(p)) ?? it.parent;
          this.#ids.set(it);
          if (it.folder) queue.push(it.id);
        }
        page = r.nextPageToken;
      }
    }
  }

  async listAll(path = ""): Promise<CloudPage> {
    if (path !== "") {
      // (A folder's contents again, as they are now: the cursor stays.)
      const id = this.#ids.idOf(path);
      if (id) await this.#listUnder([id]);
      return { entries: id ? this.#ids.under(id).map((u) => this.#entry(u)) : [], cursor: "", more: false };
    }
    // The cursor first: what changes while the folders are listed comes again after, and is taken in again.
    const { startPageToken } = await this.#json<{ startPageToken: string }>("GET", "/drive/v3/changes/startPageToken");
    this.#ids.reset(await this.#root());
    await this.#listUnder([this.#ids.root]);
    return { entries: this.#ids.entries(), cursor: startPageToken, more: false };
  }

  async listMore(cursor: string): Promise<CloudPage> {
    if (!this.#ids.root) throw new CloudError("call", "reset", 0, this.name);
    let r: { changes?: { fileId: string; removed?: boolean; file?: Raw }[]; nextPageToken?: string; newStartPageToken?: string };
    try {
      r = await this.#json("GET", "/drive/v3/changes", undefined, {
        pageToken: cursor, pageSize: "1000", includeRemoved: "true", spaces: "drive", fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS}))`,
      });
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && (e.status === 400 || e.status === 404)) throw new CloudError("call", "reset", e.status, this.name);
      throw e;
    }
    const changes: IdChange[] = (r.changes ?? []).map((c) => {
      const it = c.removed || !c.file ? null : this.#item(c.file);
      if (it && c.file?.parents && c.file.parents.length > 1) it.parent = c.file.parents.find((p) => p === this.#ids.root || this.#ids.item(p)) ?? it.parent;
      return it ?? { id: c.fileId, removed: true as const };
    });
    if (changes.some((c) => c.id === this.#ids.root && "removed" in c)) throw new CloudError("call", "reset", 0, this.name);
    const { entries, arrived } = this.#ids.apply(changes);
    if (arrived.length) {
      // (Folders moved in from elsewhere: what they hold.)
      await this.#listUnder(arrived);
      for (const id of arrived) for (const u of this.#ids.under(id)) entries.push(this.#entry(u));
    }
    const next = r.nextPageToken ?? r.newStartPageToken ?? cursor;
    return { entries, cursor: next, more: r.nextPageToken !== undefined };
  }

  async download(path: string, start?: number, end?: number): Promise<Uint8Array> {
    return (await this.#media(this.#id(path), start, end)).data;
  }
  async #media(id: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array }> {
    const range: Record<string, string> = start !== undefined ? { Range: `bytes=${start}-${end !== undefined ? end - 1 : ""}` } : {};
    const res = await callApi(this.#c, `${this.#e.api}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { method: "GET", headers: range }, why, { busy: rateLimited });
    return { data: await bodyOf(res, got) };
  }
  /** (The revision the bytes are is asked for beside them: Drive's download does not say it.) */
  async downloadWith(path: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array; entry: CloudEntry | null }> {
    const id = this.#id(path);
    const [{ data }, meta] = await Promise.all([this.#media(id, start, end, got), this.#json<Raw>("GET", `/drive/v3/files/${encodeURIComponent(id)}`, undefined, { fields: FIELDS }).catch(() => null)]);
    const it = meta ? this.#item(meta) : null;
    if (!it || it.folder) return { data, entry: null };
    const name = path.slice(path.lastIndexOf("/") + 1);
    return { data, entry: { tag: "file", path, name, rev: it.rev ?? "", size: it.size ?? data.length, ...(it.hash ? { hash: it.hash } : {}), ...(it.modified !== undefined ? { modified: it.modified } : {}) } };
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
        const parent = await this.#folder(dirOf(path));
        const made = await this.#json<Raw>("POST", "/drive/v3/files", { name: path.slice(path.lastIndexOf("/") + 1), mimeType: FOLDER, parents: [parent] }, { fields: FIELDS });
        this.#ids.set(this.#item(made)!);
        return made.id;
      })().finally(() => this.#making.delete(key));
      this.#making.set(key, making);
    }
    return making;
  }

  /** A file's head revision now (null: gone or in the bin). */
  async #headOf(id: string): Promise<string | null> {
    try {
      const r = await this.#json<Raw>("GET", `/drive/v3/files/${encodeURIComponent(id)}`, undefined, { fields: "headRevisionId,trashed" });
      return r.trashed ? null : r.headRevisionId ?? "";
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && e.status === 404) return null;
      throw e;
    }
  }

  async upload(path: string, data: Uint8Array, mode: CloudWriteMode, modified: number, autorename = false, sent?: (bytes: number) => void): Promise<CloudEntry> {
    const parent = await this.#folder(dirOf(path));
    let name = path.slice(path.lastIndexOf("/") + 1);
    let id = this.#ids.idOf(path);
    if (id && this.#ids.item(id)?.folder) throw new CloudError("call", "path/conflict/folder", 409, this.name);
    if (mode === "add" && id) {
      if (!autorename) throw new CloudError("call", "path/conflict/file", 409, this.name);
      const dot = name.lastIndexOf("."), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
      for (let i = 1; this.#ids.idOf(`${dirOf(path)}/${name}`); i++) name = `${stem} (${i})${ext}`;
      id = null;
    }
    if (typeof mode === "object") {
      // (No conditional write at Drive: the head revision is asked for first.)
      if (!id || await this.#headOf(id) !== mode.update) throw new CloudError("call", "path/conflict/file", 409, this.name);
    }
    const meta = { name, modifiedTime: new Date(Math.max(0, modified)).toISOString(), ...(id ? {} : { parents: [parent] }) };
    const raw = data.length <= SMALL ? await this.#multipart(id, meta, data) : await this.#resumable(id, meta, data, sent);
    const it = this.#item(raw);
    if (!it) throw new CloudError("call", "the file was not kept", 0, this.name);
    it.parent = parent;
    this.#ids.set(it);
    return this.#entry(it.id);
  }

  /** Metadata and bytes in one request. */
  async #multipart(id: string | null, meta: Record<string, unknown>, data: Uint8Array): Promise<Raw> {
    const boundary = `ossys${crypto.getRandomValues(new Uint32Array(2)).join("")}`;
    const head = new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const tail = new TextEncoder().encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.length + data.length + tail.length);
    body.set(head);
    body.set(data, head.length);
    body.set(tail, head.length + data.length);
    const res = await callApi(this.#c, `${this.#e.api}/upload/drive/v3/files${id ? `/${encodeURIComponent(id)}` : ""}?uploadType=multipart&fields=${FIELDS}`, {
      method: id ? "PATCH" : "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body,
    }, why, { busy: rateLimited });
    return await res.json() as Raw;
  }

  /** A resumable session: the metadata, then the bytes in pieces (308 for each but the last). */
  async #resumable(id: string | null, meta: Record<string, unknown>, data: Uint8Array, sent?: (bytes: number) => void): Promise<Raw> {
    const start = await callApi(this.#c, `${this.#e.api}/upload/drive/v3/files${id ? `/${encodeURIComponent(id)}` : ""}?uploadType=resumable&fields=${FIELDS}`, {
      method: id ? "PATCH" : "POST", headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(data.length) }, body: JSON.stringify(meta),
    }, why, { busy: rateLimited });
    const session = start.headers.get("Location");
    if (!session) throw new CloudError("call", "no upload session was given", 0, this.name);
    for (let at = 0; ;) {
      const end = Math.min(data.length, at + PIECE);
      const res = await callApi(this.#c, session, { method: "PUT", headers: { "Content-Range": `bytes ${at}-${end - 1}/${data.length}` }, body: data.subarray(at, end) as Uint8Array<ArrayBuffer> }, why, { ok: (s) => s === 308 });
      if (res.status !== 308) return await res.json() as Raw;
      // (308: what Drive has, by its Range header; from there on.)
      const had = /bytes=0-(\d+)/.exec(res.headers.get("Range") ?? "");
      at = had ? Number(had[1]) + 1 : end;
      sent?.(at);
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
      const it = this.#item(await this.#json<Raw>("GET", `/drive/v3/files/${encodeURIComponent(id)}`, undefined, { fields: FIELDS }));
      if (!it) { this.#ids.delete(id); return null; }
      it.parent = this.#ids.item(id)?.parent ?? it.parent;
      this.#ids.set(it);
      return this.#entry(id);
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && e.status === 404) { this.#ids.delete(id); return null; }
      throw e;
    }
  }

  /** Into Drive's bin; a file only if its head revision is still `rev`, when given. */
  async remove(path: string, rev?: string | null): Promise<void> {
    const id = this.#ids.idOf(path);
    if (!id || (id === this.#ids.root)) throw new CloudError("call", "path_lookup/not_found", 404, this.name);
    if (rev) {
      const now = await this.#headOf(id);
      if (now === null) { this.#ids.delete(id); throw new CloudError("call", "path_lookup/not_found", 404, this.name); }
      if (now !== rev) throw new CloudError("call", "path_write/conflict", 409, this.name);
    }
    const trash = () => this.#json("PATCH", `/drive/v3/files/${encodeURIComponent(id)}`, { trashed: true }, { fields: "id" });
    try {
      try { await trash(); } catch (e) {
        // A folder whose files were deleted first still has them as children in the bin, and Drive may refuse the folder
        // for them: those of them OSSys can see (its own, deleted already) are deleted for good, and it is asked again.
        if (!(e instanceof CloudError && e.kind === "call" && e.summary === HIDDEN_CHILD && this.#ids.item(id)?.folder)) throw e;
        if (!await this.#emptyBinOf(id)) throw e;
        await trash();
      }
    } catch (e) {
      if (e instanceof CloudError && e.kind === "call" && e.status === 404) { this.#ids.delete(id); throw new CloudError("call", "path_lookup/not_found", 404, this.name); }
      throw e;
    }
    this.#ids.delete(id);
  }

  /** Deletes for good what of a folder's is in Drive's bin and OSSys can see; whether there was any. */
  async #emptyBinOf(folder: string): Promise<boolean> {
    const gone: string[] = [];
    for (let page: string | undefined = ""; page !== undefined;) {
      const r: { files?: { id: string }[]; nextPageToken?: string } = await this.#json("GET", "/drive/v3/files", undefined, {
        q: `'${folder}' in parents and trashed = true`, pageSize: "1000", fields: "nextPageToken,files(id)", spaces: "drive", ...(page ? { pageToken: page } : {}),
      });
      gone.push(...(r.files ?? []).map((f) => f.id));
      page = r.nextPageToken;
    }
    for (const id of gone) {
      try { await this.#json("DELETE", `/drive/v3/files/${encodeURIComponent(id)}`); } catch (e) {
        if (!(e instanceof CloudError && e.kind === "call" && e.status === 404)) throw e;
      }
    }
    return gone.length > 0;
  }

  /** (Drive's batches take no condition: each goes alone, a few at once.) */
  async removeBatch(entries: { path: string; rev?: string | null }[]): Promise<(string | null)[]> {
    const out: (string | null)[] = new Array(entries.length).fill(null);
    let next = 0, stop: unknown = null;
    await Promise.all(Array.from({ length: Math.min(DELETES_AT_ONCE, entries.length) }, async () => {
      while (stop === null && next < entries.length) {
        const i = next++;
        try { await this.remove(entries[i]!.path, entries[i]!.rev); } catch (e) {
          if (e instanceof CloudError && e.kind === "call") out[i] = e.summary;
          else if (e instanceof CloudError && e.kind === "busy") out[i] = "too_many_write_operations";
          else stop ??= e;
        }
      }
    }));
    if (stop !== null) throw stop;
    return out;
  }

  async move(from: string, to: string): Promise<CloudEntry> {
    const id = this.#id(from);
    if (this.#ids.idOf(to)) throw new CloudError("call", "to/conflict/file", 409, this.name);
    const was = this.#ids.item(id)!, parent = await this.#folder(dirOf(to)), name = to.slice(to.lastIndexOf("/") + 1);
    const query: Record<string, string> = { fields: FIELDS, ...(parent !== was.parent ? { addParents: parent, removeParents: was.parent } : {}) };
    const it = this.#item(await this.#json<Raw>("PATCH", `/drive/v3/files/${encodeURIComponent(id)}`, { name }, query));
    if (!it) throw new CloudError("call", "path/not_found", 404, this.name);
    it.parent = parent;
    this.#ids.set(it);
    return this.#entry(id);
  }

  async copy(from: string, to: string): Promise<CloudEntry> {
    const id = this.#id(from);
    if (this.#ids.idOf(to)) throw new CloudError("call", "to/conflict/file", 409, this.name);
    const parent = await this.#folder(dirOf(to));
    const it = this.#item(await this.#json<Raw>("POST", `/drive/v3/files/${encodeURIComponent(id)}/copy`, { name: to.slice(to.lastIndexOf("/") + 1), parents: [parent] }, { fields: FIELDS }));
    if (!it) throw new CloudError("call", "the copy was not made", 0, this.name);
    it.parent = parent;
    this.#ids.set(it);
    return this.#entry(it.id);
  }

  /** `about.storageQuota`: no limit given is not known (an unlimited plan). */
  async space(): Promise<CloudSpace> {
    const q = (await this.#json<{ storageQuota?: { limit?: string; usage?: string } }>("GET", "/drive/v3/about", undefined, { fields: "storageQuota" })).storageQuota ?? {};
    const used = Math.max(0, Number(q.usage ?? 0)), limit = Math.max(0, Number(q.limit ?? 0));
    return limit > 0 ? { used, free: Math.max(0, limit - used), total: Math.max(limit, used), team: false } : { used, free: 0, total: 0, team: false };
  }

  saved(): unknown { return this.#ids.saved(); }
  restore(state: unknown): void { this.#ids.restore(state); }
}

/**
 * Connecting Google Drive: Google's own page, a code with PKCE. Google asks a web client for its secret too: given by
 * configuration where it is, or added by the token exchange named as `token` (the sign-in gate's, which holds the user's own).
 */
export const gdriveOAuth: CloudOAuth = {
  authorizeUrl(e, client, redirect, challenge, state) {
    const q = new URLSearchParams({
      client_id: client.id, redirect_uri: redirect, response_type: "code", scope: client.scope ?? GDRIVE_SCOPES.file, access_type: "offline", prompt: "consent",
      code_challenge: challenge, code_challenge_method: "S256", state,
    });
    return `${e.authorize}?${q}`;
  },
  exchange(fetch, e, client, code, verifier, redirect) {
    return tokenCall(fetch, e.token!, { code, grant_type: "authorization_code", code_verifier: verifier, client_id: client.id, redirect_uri: redirect, ...(client.secret ? { client_secret: client.secret } : {}) }, "Google Drive");
  },
  refresh(fetch, e, client, refresh) {
    return tokenCall(fetch, e.token!, { grant_type: "refresh_token", refresh_token: refresh, client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}) }, "Google Drive");
  },
  async revoke(fetch, e, _client, tokens) {
    // (Google's own address even where the tokens come by an exchange of the site's, which revokes nothing.)
    const revoke = e.revoke ?? e.token!.replace(/\/token$/, "/revoke");
    await fetch(revoke, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: tokens.refresh ?? tokens.access }).toString() }).catch(() => {});
  },
  async whoIs(fetch, e, access) {
    try {
      const r = await fetch(`${e.api}/drive/v3/about?fields=user(displayName,emailAddress,permissionId)`, { headers: { Authorization: `Bearer ${access}` } });
      const u = (await r.json() as { user?: { displayName?: string; emailAddress?: string; permissionId?: string } }).user ?? {};
      return { account: u.permissionId ? `gdrive:${u.permissionId}` : "", name: [u.displayName, u.emailAddress ? `<${u.emailAddress}>` : ""].filter(Boolean).join(" ") };
    } catch { return { account: "", name: "" }; }
  },
};
