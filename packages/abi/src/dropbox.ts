// Dropbox, as the user's storage: the HTTP API the page and CloudFS share.
//
// The browser is Dropbox's OAuth client itself: a public client (no secret), the authorisation code flow with
// PKCE, a refresh token (`token_access_type=offline`) that the page keeps, and short-lived access tokens it
// hands to CloudFS. OSSys's server never sees a token or a byte. The app has app-folder access: everything
// here is relative to Apps/OSSys, whose root is the path "".
//
// The API is called with CORS from the page and from CloudFS's worker. RPC calls (api.dropboxapi.com) take
// and give JSON; content calls (content.dropboxapi.com) take their argument in the Dropbox-API-Arg header,
// where every character past ASCII must be written as \uXXXX. Errors are a status and, for 409 (the call's
// own error), JSON with an `error_summary` such as "path/not_found/..". 429 and 503 ask to try again later.

import { CloudError, type CloudEntry, type CloudOAuth, type CloudPage, type CloudProvider, type CloudSpace, type CloudTokens, type CloudWriteMode, type Fetch } from "./cloud-provider.ts";

/** Where Dropbox is (a test's stand-in is somewhere else). `notify` answers `list_folder/longpoll`; where absent, `api` does. */
export interface DropboxEndpoints { authorize: string; api: string; content: string; notify?: string }
export const DROPBOX: DropboxEndpoints = { authorize: "https://www.dropbox.com/oauth2/authorize", api: "https://api.dropboxapi.com", content: "https://content.dropboxapi.com", notify: "https://notify.dropboxapi.com" };

/**
 * Why a call failed (CloudError, which every provider's calls throw): `auth`, `offline`, `call` (`summary` says why, as
 * Dropbox put it: "path/not_found/..", "path/conflict/file/..", "path/insufficient_space/.."), `busy`.
 */
export const DropboxError = CloudError;
export type DropboxError = CloudError;

/** A file or folder as Dropbox lists it (`hash`: Dropbox's content_hash, SHA-256 over the SHA-256 of each 4 MiB block). */
export type DropboxEntry = CloudEntry;

/** How much the account may still put in Dropbox (a team's space is shared with its other members). */
export type DropboxSpace = CloudSpace;

/** users/get_space_usage's answer. */
export type RawSpace = {
  used: number;
  allocation?: {
    ".tag"?: string; allocated?: number;
    // (A team's: `used` and `allocated` are the whole team's; the member may have a limit of their own within it.)
    used?: number; user_within_team_space_allocated?: number; user_within_team_space_limit_type?: { ".tag"?: string };
    user_within_team_space_used_cached?: number;
  };
};

/**
 * The space as Dropbox describes it. An individual account: its allocation, less what is used. A team's: the team's
 * shared space left (its allocation less what the whole team uses); where the member has a limit of their own within it
 * (`user_within_team_space_allocated` above 0) that stops syncing past it (limit type `stop_sync`), the less of that and
 * what is left of the member's limit (an `alert_only` limit only warns, so the shared space is what holds).
 */
export function spaceOf(r: RawSpace): DropboxSpace {
  const used = Math.max(0, r.used || 0), a = r.allocation ?? {};
  if (a[".tag"] === "individual") {
    const total = Math.max(0, a.allocated ?? 0);
    return total > 0 ? { used, free: Math.max(0, total - used), total: Math.max(total, used), team: false } : { used, free: 0, total: 0, team: false };
  }
  if (a[".tag"] === "team") {
    const allocated = Math.max(0, a.allocated ?? 0);
    if (allocated === 0) return { used, free: 0, total: 0, team: true };
    let free = Math.max(0, allocated - Math.max(0, a.used ?? used));
    const limit = a.user_within_team_space_allocated ?? 0;
    if (limit > 0 && a.user_within_team_space_limit_type?.[".tag"] === "stop_sync") {
      free = Math.min(free, Math.max(0, limit - Math.max(used, a.user_within_team_space_used_cached ?? 0)));
    }
    return { used, free, total: used + free, team: true };
  }
  return { used, free: 0, total: 0, team: false };
}

export type DropboxPage = CloudPage;
export type DropboxWriteMode = CloudWriteMode;

/** Uploads larger than this go up in pieces of this size (an upload session); one call takes at most 150 MB. */
export const DROPBOX_PIECE = 8 * 1024 * 1024;
/** The most entries one batch call takes. */
export const DROPBOX_BATCH = 1000;
/** How many times a call is tried again when Dropbox asks to wait (429, 503), the wait doubling from a second unless Dropbox names one. */
const TRIES = 5;
/** How long a call may wait for Dropbox's answer to begin (more for what it sends: see #call). */
const CALL_MS = 60_000;

type Raw = { ".tag": string; name: string; path_display?: string; path_lower?: string; rev?: string; size?: number; content_hash?: string; client_modified?: string };

function entry(raw: Raw): DropboxEntry {
  const tag = raw[".tag"] === "folder" ? "folder" : raw[".tag"] === "file" ? "file" : "deleted";
  return {
    tag, name: raw.name, path: raw.path_display ?? raw.path_lower ?? `/${raw.name}`,
    ...(raw.rev ? { rev: raw.rev } : {}), ...(raw.size !== undefined ? { size: raw.size } : {}),
    ...(raw.content_hash ? { hash: raw.content_hash } : {}),
    ...(raw.client_modified ? { modified: Date.parse(raw.client_modified) } : {}),
  };
}

/** A union's tags, outermost first, as Dropbox writes an error summary: {".tag": "path_lookup", "path_lookup": {".tag": "not_found"}} is "path_lookup/not_found". */
export function tagsOf(x: unknown): string {
  const out: string[] = [];
  for (let at = x as Record<string, unknown> | undefined; at && typeof at === "object" && typeof at[".tag"] === "string" && out.length < 8;) {
    const tag = at[".tag"] as string;
    out.push(tag);
    at = at[tag] as Record<string, unknown> | undefined;
  }
  return out.join("/");
}

/** A content call's argument, for its header: JSON with nothing past ASCII (Dropbox's rule for Dropbox-API-Arg). */
export function headerArg(arg: unknown): string {
  return JSON.stringify(arg).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A time as Dropbox takes it: to the second, in UTC. */
const dropboxTime = (ms: number) => new Date(Math.floor(Math.max(0, ms) / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** What a write commits: the path, how it may replace what is there, the time, and whether to rename on a conflict. */
const commitOf = (path: string, mode: DropboxWriteMode, modified: number, autorename: boolean) =>
  ({ path, mode: typeof mode === "string" ? mode : { ".tag": "update", update: mode.update }, autorename, client_modified: dropboxTime(modified), mute: true, strict_conflict: false });

/**
 * The API, with a token from `token`: asked again (with the one that failed) when Dropbox says it has
 * expired. Network failures are `offline`; 429 and 503 are waited out (`sleep`) a few times.
 */
export class Dropbox implements CloudProvider {
  readonly name = "Dropbox";
  readonly can = { longpoll: true, batch: true, copy: true };
  /** Names Dropbox will not take (it ignores them). */
  readonly ignored: ReadonlySet<string> = new Set(["desktop.ini", "thumbs.db", ".ds_store", "icon\r", ".dropbox", ".dropbox.attr"]);
  readonly #fetch: Fetch;
  readonly endpoints: DropboxEndpoints;
  readonly #token: (stale?: string) => Promise<string>;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(fetch: Fetch, endpoints: DropboxEndpoints, token: (stale?: string) => Promise<string>, sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))) {
    // (Called as a plain function: the browser's fetch refuses to be called on another object.)
    this.#fetch = (url, init) => fetch(url, init);
    this.endpoints = endpoints;
    this.#token = token;
    this.#sleep = sleep;
  }

  /** One call: tried again with a new token after a 401, and again after a wait when Dropbox asks. */
  async #call(url: string, init: RequestInit): Promise<Response> {
    let token = await this.#token();
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        // (Never left waiting for good: a request that gets no answer, the network having changed under it or the
        // computer having slept, counts as Dropbox not reached, and is tried again as that is. A minute, and for what
        // is sent a second more for each 20 KiB.)
        const stop = new AbortController(), sent = (init.body as { byteLength?: number } | null | undefined)?.byteLength ?? 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, no) => { timer = setTimeout(() => { stop.abort(); no(new Error("no answer")); }, CALL_MS + sent / 20); });
        try {
          res = await Promise.race([this.#fetch(url, { ...init, signal: init.signal ?? stop.signal, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } }), late]);
        } finally { clearTimeout(timer); }
      } catch {
        throw new DropboxError("offline", "Dropbox could not be reached");
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => "");
      let body: { error_summary?: string; error?: { retry_after?: number; ".tag"?: string } } = {};
      try { body = JSON.parse(text) as typeof body; } catch { /* not JSON */ }
      if (res.status === 401) {
        if (renewed) throw new DropboxError("auth", body.error_summary ?? "the token is not accepted", 401);
        renewed = true;
        token = await this.#token(token);
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        if (attempt + 1 >= TRIES) throw new DropboxError("busy", body.error_summary ?? `Dropbox is busy (${res.status})`, res.status);
        const asked = Number(res.headers.get("Retry-After") ?? body.error?.retry_after ?? NaN);
        await this.#sleep(Number.isFinite(asked) && asked >= 0 ? Math.min(asked, 300) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      if (res.status >= 500 && attempt + 1 < TRIES) { await this.#sleep(1000 * 2 ** attempt); continue; }
      throw new DropboxError("call", body.error_summary ?? (text.slice(0, 200) || `HTTP ${res.status}`), res.status);
    }
  }

  async #rpc<T>(name: string, arg: unknown): Promise<T> {
    const res = await this.#call(`${this.endpoints.api}/2/${name}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: arg === null ? "null" : JSON.stringify(arg) });
    return await res.json() as T;
  }

  async #content(name: string, arg: unknown, body?: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
    return this.#call(`${this.endpoints.content}/2/${name}`, {
      method: "POST",
      headers: { "Dropbox-API-Arg": headerArg(arg), ...(body ? { "Content-Type": "application/octet-stream" } : {}), ...headers },
      ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
    });
  }

  /** Everything under the app folder (or under `path` in it), a page at a time (then `listMore` with the cursor until `more` is false). */
  async listAll(path = ""): Promise<DropboxPage> {
    const r = await this.#rpc<{ entries: Raw[]; cursor: string; has_more: boolean }>("files/list_folder", { path, recursive: true, include_deleted: false, limit: 2000 });
    return { entries: r.entries.map(entry), cursor: r.cursor, more: r.has_more };
  }

  /** What has changed since `cursor` (deleted entries included). A cursor Dropbox no longer knows is `call` with a summary starting "reset". */
  async listMore(cursor: string): Promise<DropboxPage> {
    const r = await this.#rpc<{ entries: Raw[]; cursor: string; has_more: boolean }>("files/list_folder/continue", { cursor });
    return { entries: r.entries.map(entry), cursor: r.cursor, more: r.has_more };
  }

  /**
   * Waits (up to `seconds`, 30 to 480, plus Dropbox's own jitter) for a change after `cursor`: `changes` true when there
   * is one to fetch with `listMore`; `backoff`, seconds to wait before asking again. It takes no token (the cursor is
   * enough) and is not tried again: `offline` if Dropbox cannot be reached (or `signal` ends it), `call` otherwise
   * ("reset" for a cursor Dropbox no longer knows).
   */
  async longpoll(cursor: string, seconds: number, signal?: AbortSignal): Promise<{ changes: boolean; backoff?: number }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.endpoints.notify ?? this.endpoints.api}/2/files/list_folder/longpoll`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cursor, timeout: seconds }), ...(signal ? { signal } : {}) });
    } catch {
      throw new DropboxError("offline", "Dropbox could not be reached");
    }
    const text = await res.text().catch(() => "");
    let body: { changes?: boolean; backoff?: number; error_summary?: string; error?: { ".tag"?: string } } = {};
    try { body = JSON.parse(text) as typeof body; } catch { /* not JSON */ }
    if (!res.ok) throw new DropboxError(res.status === 429 || res.status >= 500 ? "busy" : "call", body.error_summary ?? body.error?.[".tag"] ?? (text.slice(0, 200) || `HTTP ${res.status}`), res.status);
    return { changes: body.changes === true, ...(typeof body.backoff === "number" ? { backoff: body.backoff } : {}) };
  }

  /** A file's bytes, or those from `start` to `end` (exclusive). */
  async download(path: string, start?: number, end?: number): Promise<Uint8Array> {
    return (await this.downloadWith(path, start, end)).data;
  }

  /**
   * A file's bytes (or a range of them) and what Dropbox says of the revision they are (null where it does not say).
   * `got`: told of each piece as it comes.
   */
  async downloadWith(path: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array; entry: DropboxEntry | null }> {
    const range: Record<string, string> = start !== undefined ? { Range: `bytes=${start}-${end !== undefined ? end - 1 : ""}` } : {};
    const res = await this.#content("files/download", { path }, undefined, range);
    let meta: DropboxEntry | null = null;
    try { const said = res.headers.get("Dropbox-API-Result"); if (said) meta = entry({ ...JSON.parse(said) as Raw, ".tag": "file" }); } catch { /* not said */ }
    if (!got || !res.body) return { data: new Uint8Array(await res.arrayBuffer()), entry: meta };
    const pieces: Uint8Array[] = [];
    let size = 0;
    for (const reader = res.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(value);
      size += value.length;
      got(value.length);
    }
    const data = new Uint8Array(size);
    for (let at = 0, i = 0; i < pieces.length; at += pieces[i]!.length, i++) data.set(pieces[i]!, at);
    return { data, entry: meta };
  }

  /** Writes a file as `mode` allows (a conflict is `call` with "path/conflict/..."); in pieces if it is large. */
  async upload(path: string, data: Uint8Array, mode: DropboxWriteMode, modified: number, autorename = false, sent?: (bytes: number) => void): Promise<DropboxEntry> {
    const commit = commitOf(path, mode, modified, autorename);
    if (data.length <= DROPBOX_PIECE) return entry(await (await this.#content("files/upload", commit, data)).json() as Raw);
    const first = await (await this.#content("files/upload_session/start", { close: false }, data.subarray(0, DROPBOX_PIECE))).json() as { session_id: string };
    let offset = DROPBOX_PIECE;
    sent?.(offset);
    for (; offset + DROPBOX_PIECE < data.length; offset += DROPBOX_PIECE) {
      await this.#content("files/upload_session/append_v2", { cursor: { session_id: first.session_id, offset }, close: false }, data.subarray(offset, offset + DROPBOX_PIECE));
      sent?.(offset + DROPBOX_PIECE);
    }
    const done = await this.#content("files/upload_session/finish", { cursor: { session_id: first.session_id, offset }, commit }, data.subarray(offset));
    return entry(await done.json() as Raw);
  }

  /**
   * An upload session holding all of `data` (at most DROPBOX_PIECE), closed at once, for `commitBatch`: its id. Sending a
   * session's data takes no lock at Dropbox; only the commit writes.
   */
  async session(data: Uint8Array): Promise<string> {
    return (await (await this.#content("files/upload_session/start", { close: true }, data)).json() as { session_id: string }).session_id;
  }

  /**
   * Commits closed sessions as files, at most DROPBOX_BATCH at once, in one write (`upload_session/finish_batch_v2`,
   * answered at once): for each, in order, the file as saved, or why not as Dropbox says it ("path/conflict/file",
   * "too_many_write_operations", "lookup_failed/not_found").
   */
  async commitBatch(entries: { session: string; size: number; path: string; mode: DropboxWriteMode; modified: number }[]): Promise<(DropboxEntry | string)[]> {
    const r = await this.#rpc<{ entries?: ({ ".tag"?: string; failure?: unknown } & Raw)[] }>("files/upload_session/finish_batch_v2", {
      entries: entries.map((e) => ({ cursor: { session_id: e.session, offset: e.size }, commit: commitOf(e.path, e.mode, e.modified, false) })),
    });
    return entries.map((_, i) => {
      const x = r.entries?.[i];
      return x?.[".tag"] === "success" ? entry({ ...x, ".tag": "file" }) : tagsOf(x?.failure) || "unknown";
    });
  }

  async createFolder(path: string): Promise<DropboxEntry> {
    return entry({ ...(await this.#rpc<{ metadata: Raw }>("files/create_folder_v2", { path, autorename: false })).metadata, ".tag": "folder" });
  }

  /** What Dropbox has at `path` now (null: nothing). */
  async metadata(path: string): Promise<DropboxEntry | null> {
    try { return entry(await this.#rpc<Raw>("files/get_metadata", { path })); } catch (e) {
      if (e instanceof DropboxError && e.kind === "call" && /not_found/.test(e.summary)) return null;
      throw e;
    }
  }

  /** Deletes a file or a folder with everything in it; a file only if it is still revision `rev`, when given (Dropbox takes none for a folder). */
  async remove(path: string, rev?: string | null): Promise<void> { await this.#rpc("files/delete_v2", { path, ...(rev ? { parent_rev: rev } : {}) }); }

  /**
   * Deletes several at once (at most DROPBOX_BATCH; files only if still at `rev`): `files/delete_batch`, a job Dropbox
   * runs behind, asked after with `delete_batch/check`. For each, in order, null once deleted, or why not as Dropbox
   * says it ("path_lookup/not_found", "too_many_write_operations"). The whole job refused is `busy` for too many writes
   * at once, else `call`.
   */
  async removeBatch(entries: { path: string; rev?: string | null }[]): Promise<(string | null)[]> {
    type Status = { ".tag"?: string; async_job_id?: string; entries?: { ".tag"?: string; failure?: unknown }[] };
    let s = await this.#rpc<Status>("files/delete_batch", { entries: entries.map((e) => ({ path: e.path, ...(e.rev ? { parent_rev: e.rev } : {}) })) });
    const job = s.async_job_id;
    for (let wait = 100; job && (s[".tag"] === "async_job_id" || s[".tag"] === "in_progress"); wait = Math.min(wait * 2, 2000)) {
      await this.#sleep(wait);
      s = await this.#rpc<Status>("files/delete_batch/check", { async_job_id: job });
    }
    if (s[".tag"] === "complete") return entries.map((_, i) => { const r = s.entries?.[i]; return r?.[".tag"] === "success" ? null : tagsOf(r?.failure) || "unknown"; });
    const why = tagsOf(s) || "the batch was not done";
    throw new DropboxError(/too_many_write_operations/.test(why) ? "busy" : "call", why);
  }

  async move(from: string, to: string): Promise<DropboxEntry> {
    return entry((await this.#rpc<{ metadata: Raw }>("files/move_v2", { from_path: from, to_path: to, autorename: false, allow_ownership_transfer: false })).metadata);
  }

  /** A copy made in Dropbox (`files/copy_v2`): a `to/conflict` error if anything is at `to`. */
  async copy(from: string, to: string): Promise<DropboxEntry> {
    return entry((await this.#rpc<{ metadata: Raw }>("files/copy_v2", { from_path: from, to_path: to, autorename: false })).metadata);
  }

  /** The account's space (`users/get_space_usage`, which the scope account_info.read allows): see `spaceOf`. */
  async space(): Promise<DropboxSpace> {
    return spaceOf(await this.#rpc<RawSpace>("users/get_space_usage", null));
  }
}

// --- Connecting: OAuth 2 with PKCE, in the page --------------------------------------------------------------

/** What connecting gives: an access token and when it expires, the refresh token (only from a code), and whose account it is. */
export type DropboxTokens = CloudTokens;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A PKCE verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

/** Where to send the user to allow OSSys its folder (and back to `redirect` with a code and `state`). */
export function authorizeUrl(endpoints: DropboxEndpoints, appKey: string, redirect: string, challenge: string, state: string): string {
  const q = new URLSearchParams({ client_id: appKey, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", token_access_type: "offline", redirect_uri: redirect, state });
  return `${endpoints.authorize}?${q}`;
}

async function tokenCall(fetch: Fetch, endpoints: DropboxEndpoints, form: Record<string, string>, now: number): Promise<DropboxTokens> {
  let res: Response;
  try {
    res = await fetch(`${endpoints.api}/oauth2/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  } catch {
    throw new DropboxError("offline", "Dropbox could not be reached");
  }
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; refresh_token?: string; account_id?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    // (invalid_grant: the refresh token was revoked, or the code is spent. Anything else at 4xx is ours to fix, but means the same to the user.)
    if (res.status >= 500 || res.status === 429) throw new DropboxError("busy", body.error_description ?? `Dropbox is busy (${res.status})`, res.status);
    throw new DropboxError("auth", body.error_description ?? body.error ?? `HTTP ${res.status}`, res.status);
  }
  return { access: body.access_token, expires: now + (body.expires_in ?? 14_400) * 1000, ...(body.refresh_token ? { refresh: body.refresh_token } : {}), account: body.account_id ?? "" };
}

/** Exchanges the code Dropbox sent back for tokens. */
export function exchangeCode(fetch: Fetch, endpoints: DropboxEndpoints, appKey: string, code: string, verifier: string, redirect: string, now = Date.now()): Promise<DropboxTokens> {
  return tokenCall(fetch, endpoints, { code, grant_type: "authorization_code", code_verifier: verifier, client_id: appKey, redirect_uri: redirect }, now);
}

/** A new access token from the refresh token (no secret: a public client). */
export function refreshTokens(fetch: Fetch, endpoints: DropboxEndpoints, appKey: string, refresh: string, now = Date.now()): Promise<DropboxTokens> {
  return tokenCall(fetch, endpoints, { grant_type: "refresh_token", refresh_token: refresh, client_id: appKey }, now);
}

/** Tells Dropbox to forget a token (disconnecting). Failures are not reported: the token is forgotten here anyway. */
export async function revokeToken(fetch: Fetch, endpoints: DropboxEndpoints, access: string): Promise<void> {
  await fetch(`${endpoints.api}/2/auth/token/revoke`, { method: "POST", headers: { Authorization: `Bearer ${access}` } }).catch(() => {});
}

/** Connecting Dropbox, as the page does it (the table every provider of the user's storage fills: CloudOAuth). */
export const dropboxOAuth: CloudOAuth = {
  authorizeUrl: (e, client, redirect, challenge, state) => authorizeUrl(e as DropboxEndpoints, client.id, redirect, challenge, state),
  exchange: (fetch, e, client, code, verifier, redirect) => exchangeCode(fetch, e as DropboxEndpoints, client.id, code, verifier, redirect),
  refresh: (fetch, e, client, refresh) => refreshTokens(fetch, e as DropboxEndpoints, client.id, refresh),
  revoke: (fetch, e, _client, tokens) => revokeToken(fetch, e as DropboxEndpoints, tokens.access),
  async whoIs(fetch, e, access) {
    try {
      const r = await fetch(`${e.api}/2/users/get_current_account`, { method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" }, body: "null" });
      const who = await r.json() as { account_id?: string; name?: { display_name?: string }; email?: string };
      return { account: who.account_id ?? "", name: [who.name?.display_name, who.email ? `<${who.email}>` : ""].filter(Boolean).join(" ") };
    } catch { return { account: "", name: "" }; }
  },
};
