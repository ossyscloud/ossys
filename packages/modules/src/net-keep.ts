// Responses a program asks Net to keep, in the browser's Cache API, so that fetching the same thing
// again in a later session is local (the scientific Python's wheels, which are public
// downloads, not user files, so no user file is kept in the browser). Asked for by a request header, which is
// taken off before the request leaves, so no interface changed:
//
//   ossys-keep: sha256=<hex>   a GET whose body must have that SHA-256: answered from what is kept
//                              if that has it (checked at every use), else fetched, and kept if so
//   ossys-keep: immutable      a GET of something that never changes at that URL (a pinned
//                              release's index): kept as it comes, answered from what is kept
//   ossys-keep: clear          forget everything kept; answered here (200, the count as text)
//
// What is kept is at most KEEP_LIMIT bytes; the longest unused goes first. Where there is no Cache
// API (Node, a page that is not a secure context) nothing is kept and requests pass as they are.
//
// Kept for each account apart (24 Dec 2026, Net 0.5.6): a store of its own for the user the page runs as (the gate's
// login, `user=` in Net's boot arguments; "user" without a gate), so that what one account's program kept, which may have
// been fetched with its Authorization header, is never answered to another's on the same browser. The one store of
// before, shared, is deleted when Net starts.

export const KEEP_HEADER = "ossys-keep";
/** How much may be kept, in bytes, in all. */
export const KEEP_LIMIT = 1024 * 1024 * 1024;
const STORE = "ossys-net-kept";
/** The store of one account (`user` the Env module's form, name:uid:gid; its name and uid name the store). */
export const storeOf = (user: string): string => `${STORE} ${user.split(":").slice(0, 2).join(":") || "user"}`;
/** The index of what is kept (url, size, last use), itself kept under a name no request can have. */
const INDEX = "https://ossys.invalid/kept-index";

type Entry = { url: string; size: number; used: number };

function store(user: string): Promise<Cache> | null {
  const c = (globalThis as { caches?: CacheStorage }).caches;
  return c ? c.open(storeOf(user)) : null;
}

/** The shared store of before accounts were kept apart, deleted (once a start). */
export async function forgetShared(): Promise<void> {
  await (globalThis as { caches?: CacheStorage }).caches?.delete(STORE).catch(() => false);
}

async function readIndex(cache: Cache): Promise<Entry[]> {
  try { return (await (await cache.match(INDEX))?.json() as Entry[] | undefined) ?? []; } catch { return []; }
}
async function writeIndex(cache: Cache, index: Entry[]): Promise<void> {
  await cache.put(INDEX, new Response(JSON.stringify(index), { headers: { "content-type": "application/json" } }));
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a request's `ossys-keep` header asks: null if it has none (or one Net does not know). */
export function keepWanted(headers: { name: string; value: string }[]): { sha256?: string; immutable?: true; clear?: true } | null {
  const h = headers.find((x) => x.name.toLowerCase() === KEEP_HEADER);
  if (!h) return null;
  const v = h.value.trim().toLowerCase();
  if (v === "clear") return { clear: true };
  if (v === "immutable") return { immutable: true };
  const m = /^sha256=([0-9a-f]{64})$/.exec(v);
  return m ? { sha256: m[1]! } : null;
}

/** Forgets everything the account kept; how many responses there were. */
export async function clearKept(user: string): Promise<number> {
  const open = store(user);
  if (!open) return 0;
  const n = (await readIndex(await open)).length;
  await (globalThis as { caches?: CacheStorage }).caches!.delete(storeOf(user));
  return n;
}

/** A kept response for `url` that is what `want` asks (its SHA-256 checked again now), or null. */
export async function findKept(user: string, url: string, want: { sha256?: string; immutable?: true }): Promise<{ response: Response; body: Uint8Array } | null> {
  const open = store(user);
  if (!open) return null;
  const cache = await open;
  const hit = await cache.match(url);
  if (!hit) return null;
  const body = new Uint8Array(await hit.arrayBuffer());
  if (want.sha256 && (await sha256(body)) !== want.sha256) { await cache.delete(url); return null; }
  const index = await readIndex(cache);
  const e = index.find((x) => x.url === url);
  if (e) { e.used = Date.now(); await writeIndex(cache, index); }
  return { response: hit, body };
}

/** Keeps a fetched response's body under `url` if it is what `want` asks, making room as needed. */
export async function keepResponse(user: string, url: string, r: Response, body: Uint8Array, want: { sha256?: string; immutable?: true }): Promise<void> {
  const open = store(user);
  if (!open || r.status !== 200 || body.length > KEEP_LIMIT) return;
  if (want.sha256 && (await sha256(body)) !== want.sha256) return;
  const cache = await open;
  const index = (await readIndex(cache)).filter((x) => x.url !== url);
  index.sort((a, b) => a.used - b.used);
  let total = index.reduce((n, x) => n + x.size, 0);
  while (index.length && total + body.length > KEEP_LIMIT) {
    const old = index.shift()!;
    total -= old.size;
    await cache.delete(old.url);
  }
  const headers: [string, string][] = [];
  r.headers.forEach((value, name) => headers.push([name, value]));
  await cache.put(url, new Response(body as Uint8Array<ArrayBuffer>, { status: 200, statusText: r.statusText, headers }));
  index.push({ url, size: body.length, used: Date.now() });
  await writeIndex(cache, index);
}
