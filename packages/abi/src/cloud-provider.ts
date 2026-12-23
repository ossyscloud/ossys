// What CloudFS needs of a provider of the user's storage (Dropbox, Google Drive, OneDrive): one file each,
// implementing `CloudProvider` over the provider's HTTP API, with paths in Dropbox's terms ("" for the folder that is
// /home, "/a/b" below it). CloudFS (packages/modules/src/cloudfs.ts) is the same for all of them: the listing and its
// cursor, contents by hash, saving and deleting behind, conflicts kept beside. What a provider cannot do it says in
// `can`, and CloudFS goes the plain way instead (each file uploaded alone, no longpoll: a look before use as before).
//
// Errors are `CloudError`s whose `summary` uses Dropbox's words, which CloudFS reads: "path/not_found",
// "path/conflict/file" (or "/folder"), "to/conflict/file", "path_write/conflict" (a delete's condition not met),
// "reset" (a cursor no longer known: the whole listing is asked for again), "too_many_write_operations",
// "path/insufficient_space", "path/disallowed_name", "no_write_permission".

/**
 * Why a call failed. `auth`: the token is no good and a new one did not help (the user must connect again);
 * `offline`: the provider could not be reached; `call`: it refused this call (`summary` says why, in the words above);
 * `busy`: still refused after waiting as asked (429, 503).
 */
export class CloudError extends Error {
  readonly kind: "auth" | "offline" | "call" | "busy";
  readonly summary: string;
  readonly status: number;
  constructor(kind: CloudError["kind"], summary: string, status = 0, who = "Dropbox") {
    super(`${who}: ${summary}`);
    this.name = "CloudError";
    this.kind = kind;
    this.summary = summary;
    this.status = status;
  }
}

/** A file or folder as the provider lists it (or one that was deleted, in a list of changes). `path` is as the user named it. */
export interface CloudEntry {
  tag: "file" | "folder" | "deleted";
  path: string;
  name: string;
  /** What changes when the contents change (Dropbox's rev, Drive's head revision, OneDrive's eTag): a write's condition. */
  rev?: string;
  size?: number;
  /** The provider's own hash of the contents (any kind: only compared, and the key of the copy kept in the browser). */
  hash?: string;
  /** The time it was last changed, in ms since 1970. */
  modified?: number;
}

/** A page of the listing, or of the changes since a cursor. */
export interface CloudPage { entries: CloudEntry[]; cursor: string; more: boolean }

/** How much the account may still put there (`total` 0 with `free` 0: not known); `team`: shared with others. */
export interface CloudSpace { used: number; free: number; total: number; team: boolean }

/** How an upload may replace what is there: only that revision (`update`), nothing (`add`), or anything (`overwrite`). */
export type CloudWriteMode = { update: string } | "add" | "overwrite";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Where a provider is (a test's stand-in is somewhere else). Each provider's own fields. */
export type CloudEndpoints = { authorize: string; api: string; content?: string; notify?: string; token?: string; revoke?: string };

export interface CloudProvider {
  /** As the user sees it, in messages ("Dropbox"). */
  readonly name: string;
  readonly can: {
    /** `longpoll` waits at the provider for a change after a cursor. */
    longpoll: boolean;
    /** `session` and `commitBatch`: small files saved together in one commit. */
    batch: boolean;
    /** `copy`: a file copied by the provider itself, nothing sent from here. */
    copy: boolean;
  };
  /** Names the provider will not take: refused here at once. */
  readonly ignored: ReadonlySet<string>;
  /** Everything under the folder (or under `path` in it), a page at a time (then `listMore` with the cursor until `more` is false). */
  listAll(path?: string): Promise<CloudPage>;
  /** What has changed since `cursor` (deleted entries included); a cursor no longer known is `call` "reset". */
  listMore(cursor: string): Promise<CloudPage>;
  longpoll?(cursor: string, seconds: number, signal?: AbortSignal): Promise<{ changes: boolean; backoff?: number }>;
  /**
   * A provider with no list of changes (an S3 bucket): one folder's entries as they are now. CloudFS then lists the whole
   * folder once (`listAll`, at the first connection) and afterwards looks at a directory when it is used and its last look
   * is older than `freshMs`, never on a timer; `listMore` is not asked.
   */
  listDir?(path: string): Promise<CloudEntry[]>;
  readonly freshMs?: number;
  /** Asks again at once, whatever pause it keeps after a refusal for now (Sync now: an S3-compatible bucket's hold after a cap). */
  release?(): void;
  download(path: string, start?: number, end?: number): Promise<Uint8Array>;
  /** A file's bytes and the revision they are (null where not said); `got`: told of each piece as it comes. */
  downloadWith(path: string, start?: number, end?: number, got?: (bytes: number) => void): Promise<{ data: Uint8Array; entry: CloudEntry | null }>;
  /** Writes a file as `mode` allows (a conflict is `call` "path/conflict/file"), making the folders above it; `sent`: bytes sent so far. */
  upload(path: string, data: Uint8Array, mode: CloudWriteMode, modified: number, autorename?: boolean, sent?: (bytes: number) => void): Promise<CloudEntry>;
  session?(data: Uint8Array): Promise<string>;
  commitBatch?(entries: { session: string; size: number; path: string; mode: CloudWriteMode; modified: number }[]): Promise<(CloudEntry | string)[]>;
  /** Makes a folder (and those above it); "path/conflict/folder" if something is there. */
  createFolder(path: string): Promise<CloudEntry>;
  /** What the provider has at `path` now (null: nothing). */
  metadata(path: string): Promise<CloudEntry | null>;
  /** Deletes a file or a folder with everything in it; a file only if still revision `rev`, when given. */
  remove(path: string, rev?: string | null): Promise<void>;
  /** Deletes several: for each, in order, null once deleted, or why not (in the words above). */
  removeBatch(entries: { path: string; rev?: string | null }[]): Promise<(string | null)[]>;
  move(from: string, to: string): Promise<CloudEntry>;
  copy?(from: string, to: string): Promise<CloudEntry>;
  space(): Promise<CloudSpace>;
  /** What the provider keeps of its own beside the listing between visits (its ids), and takes back at the next. */
  saved?(): unknown;
  restore?(state: unknown): void;
}

/** How many times a call is tried again when the provider asks to wait, the wait doubling from a second unless it names one. */
const TRIES = 5;
/** How long a call may wait for the answer to begin (a second more for each 20 KiB it sends). */
const CALL_MS = 60_000;

/** What a provider's calls go through: its fetch, its token (asked again with the one refused), its sleep, its name. */
export interface CallContext {
  fetch: Fetch;
  token(stale?: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  who: string;
}

/**
 * One call to a provider's API, as Dropbox's are made: with the token (unless `bare`: an address the provider gave that
 * carries its own authority), tried again with a new token after a 401, after a wait when the provider asks (429, 503,
 * and what `busy` says is that), and after a server's error; never left waiting for good (a minute, more for what it
 * sends: then `offline`, tried again as that is). Any other refusal is `call`, its summary in Dropbox's words (`why`).
 */
export async function callApi(c: CallContext, url: string, init: RequestInit, why: (status: number, body: Record<string, unknown>, text: string) => string,
  o: { bare?: boolean; ok?: (status: number) => boolean; busy?: (status: number, body: Record<string, unknown>) => boolean } = {}): Promise<Response> {
  let token = o.bare ? "" : await c.token();
  let renewed = false;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      const stop = new AbortController(), sent = (init.body as { byteLength?: number } | null | undefined)?.byteLength ?? 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => { stop.abort(); no(new Error("no answer")); }, CALL_MS + sent / 20); });
      const headers = { ...(init.headers as Record<string, string>), ...(o.bare ? {} : { Authorization: `Bearer ${token}` }) };
      try { res = await Promise.race([c.fetch(url, { ...init, signal: init.signal ?? stop.signal, headers }), late]); } finally { clearTimeout(timer); }
    } catch {
      throw new CloudError("offline", `${c.who} could not be reached`, 0, c.who);
    }
    if (res.ok || o.ok?.(res.status)) return res;
    const text = await res.text().catch(() => "");
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
    if (res.status === 401 && !o.bare) {
      if (renewed) throw new CloudError("auth", "the token is not accepted", 401, c.who);
      renewed = true;
      token = await c.token(token);
      continue;
    }
    if (res.status === 429 || res.status === 503 || o.busy?.(res.status, body)) {
      if (attempt + 1 >= TRIES) throw new CloudError("busy", why(res.status, body, text) || `${c.who} is busy (${res.status})`, res.status, c.who);
      const asked = Number(res.headers.get("Retry-After") ?? NaN);
      await c.sleep(Number.isFinite(asked) && asked >= 0 ? Math.min(asked, 300) * 1000 : 1000 * 2 ** attempt);
      continue;
    }
    if (res.status >= 500 && res.status !== 507 && attempt + 1 < TRIES) { await c.sleep(1000 * 2 ** attempt); continue; }
    throw new CloudError("call", why(res.status, body, text) || text.slice(0, 200) || `HTTP ${res.status}`, res.status, c.who);
  }
}

/** A response's bytes, each piece told to `got` as it comes. */
export async function bodyOf(res: Response, got?: (bytes: number) => void): Promise<Uint8Array> {
  if (!got || !res.body) return new Uint8Array(await res.arrayBuffer());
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
  return data;
}

// --- Connecting: OAuth 2 with PKCE, in the page ------------------------------------------------------------

/** What connecting gives: an access token and when it expires, the refresh token (from a code, and where the provider renews it), and whose account. */
export interface CloudTokens { access: string; expires: number; refresh?: string; account: string }

/** This OSSys's registration with a provider (configuration, read when the page is built). */
export interface CloudClient { id: string; secret?: string; tenant?: string; scope?: string }

/** How the page connects a provider by OAuth (Dropbox's, Google Drive's and OneDrive's, each in its own file). */
export interface CloudOAuth {
  authorizeUrl(e: CloudEndpoints, client: CloudClient, redirect: string, challenge: string, state: string): string;
  exchange(fetch: Fetch, e: CloudEndpoints, client: CloudClient, code: string, verifier: string, redirect: string): Promise<CloudTokens>;
  refresh(fetch: Fetch, e: CloudEndpoints, client: CloudClient, refresh: string): Promise<CloudTokens>;
  /** Tells the provider to forget the token, where it can be told (failures not reported). */
  revoke(fetch: Fetch, e: CloudEndpoints, client: CloudClient, tokens: CloudTokens): Promise<void>;
  /** Whose account the token is: an id that names it, and "Name <address>" as the provider says. */
  whoIs(fetch: Fetch, e: CloudEndpoints, access: string): Promise<{ account: string; name: string }>;
}

/** A token endpoint's answer (a form posted), as tokens; `auth` for a refusal, `busy` or `offline` otherwise. */
export async function tokenCall(fetch: Fetch, url: string, form: Record<string, string>, who: string, now = Date.now()): Promise<CloudTokens> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  } catch {
    throw new CloudError("offline", `${who} could not be reached`, 0, who);
  }
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; refresh_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    if (res.status >= 500 || res.status === 429) throw new CloudError("busy", body.error_description ?? `${who} is busy (${res.status})`, res.status, who);
    throw new CloudError("auth", body.error_description ?? body.error ?? `HTTP ${res.status}`, res.status, who);
  }
  return { access: body.access_token, expires: now + (body.expires_in ?? 3600) * 1000, ...(body.refresh_token ? { refresh: body.refresh_token } : {}), account: "" };
}
