// The account behind the sign-in gate. When the page starts with a network, it asks the gate about
// the account beside starting (never before, never waited for: an offline start asks nothing and boots from what the
// browser kept). The gate answers a summary (for Configure's Account section, as the read-only option
// system.account); 401 for a session that has merely ended (the "Sign in again" bar's business, and the offline copy
// stays); or 403 with the state when the cookie it signed names an account that is disabled, removed or expired. Then
// the page deletes what the browser kept of OSSys and goes to the gate's page saying so (which has the browser clear
// the site's storage too). A browser that stays offline keeps its copy until it is next online: nothing can stop that.

/** What the gate says of the account (`GET /gate/api/account`). */
export interface AccountSummary { login: string; name: string; email: string; role: string; networking: boolean; expires: number | null; url: string }
export type AccountAnswer = { kind: "summary"; summary: AccountSummary } | { kind: "inactive"; state: string } | null;

/** Asks the gate; null when there is no answer worth acting on (no gate, offline, a session that ended). */
export async function askAccount(): Promise<AccountAnswer> {
  try {
    const r = await fetch("/gate/api/account", { credentials: "same-origin", cache: "no-store" });
    if (r.status === 403) {
      const said = await r.json().catch(() => ({})) as { state?: unknown };
      // (Only the gate's own word, with a state, counts: a 403 from anything else deletes nothing.)
      return typeof said.state === "string" && ["disabled", "removed", "expired"].includes(said.state) ? { kind: "inactive", state: said.state } : null;
    }
    if (!r.ok) return null;
    const s = await r.json() as Partial<AccountSummary>;
    if (typeof s.login !== "string" || typeof s.email !== "string" || typeof s.url !== "string") return null;
    return { kind: "summary", summary: { login: s.login, name: String(s.name ?? ""), email: s.email, role: String(s.role ?? "user"), networking: s.networking === true, expires: typeof s.expires === "number" ? s.expires : null, url: s.url } };
  } catch {
    return null;
  }
}

/** The account this browser last ran OSSys as (the gate's `<name>:<uid>`), in local storage. */
const ACCOUNT_KEY = "ossys-account";
/**
 * Notes that only say whether suspended sessions are kept, which the Filer puts right at its next start: kept through
 * a Log out, so that a kept session with frozen programs still holds back an update at the next start (boot.ts).
 */
const NOTES_KEPT = ["ossys-sessions", "ossys-exact-sessions"];

/**
 * Deletes what this browser kept of the user, as against the system (Log out; another account signing in here): the
 * storage's connections (IndexedDB `ossys-storage`: tokens, a bucket's keys, host folders' handles, and `ossys-host`
 * of before), the copy of the files kept for offline use and the changes waiting to be sent (OPFS `ossys-cloud`, and
 * `ossys-home`, of OPFSFS before 1.6), the language models downloaded (OPFS `ossys-models`), the look drawn before the Choices are read (`ossys-look`: theme, icons, backdrop picture), the
 * WireGuard tunnel's configuration and key (IndexedDB `ossys-tunnel`, sealed by the Net module: net-tunnel.ts), Angus's model
 * and its key (`ossys-model`, sealed by it too: net-model.ts), the pairing with OSSys Helper (`ossys-helper`: net-helper.ts), and
 * local storage (the Choices' copy, the buckets agreed to, and the rest) but the notes above, and the Net module's kept
 * downloads of the account (`whose`, the note's `<name>:<uid>`: Cache Storage `ossys-net-kept <name>:<uid>`,
 * net-keep.ts), which may have been fetched with its Authorization header; every account's where it is not known whose
 * it all was (a browser OSSys 1.3 left, which wrote no note). Kept: the system's own (the image's blobs, `ossys-image`;
 * the service worker and its caches; the Node sandbox's), which are the same for every user. Each part is tried
 * whatever the others do; to be run while no kernel worker holds any of it. The note of whose it all was goes last,
 * once the rest has been tried: a forgetting cut short (the tab closed during a Log out) leaves it, so that another
 * account signing in here finishes the job (forgetIfAnotherAccount, which writes its own note and says `noted`).
 */
export async function forgetAccount(noted = false, whose: string | null = note()): Promise<void> {
  forgetLocal();
  const jobs: Promise<unknown>[] = [];
  if (navigator.storage?.getDirectory) {
    // (A file a worker just let go may refuse for a moment: tried once more.)
    const remove = (root: FileSystemDirectoryHandle, name: string) => root.removeEntry(name, { recursive: true })
      .catch((e: unknown) => (e as { name?: string } | null)?.name === "NotFoundError" ? undefined : new Promise((later) => setTimeout(later, 300)).then(() => root.removeEntry(name, { recursive: true })))
      .catch(() => {});
    jobs.push(navigator.storage.getDirectory().then((root) => Promise.all(["ossys-cloud", "ossys-home", "ossys-models", "ossys-look"].map((name) => remove(root, name)))));
  }
  if (typeof indexedDB !== "undefined") jobs.push(...["ossys-storage", "ossys-host", "ossys-tunnel", "ossys-model", "ossys-helper"].map(deleteDatabase));
  if (typeof caches !== "undefined") {
    const kept = whose ? Promise.resolve([`${NET_KEPT}${whose}`]) : caches.keys().then((names) => names.filter((n) => n.startsWith(NET_KEPT)));
    jobs.push(kept.then((names) => Promise.all(names.map((n) => caches.delete(n)))));
  }
  await Promise.allSettled(jobs);
  if (!noted) try { localStorage.removeItem(ACCOUNT_KEY); } catch { /* nothing kept */ }
}
/** The Net module's kept downloads of an account are the Cache Storage store of this name and `<name>:<uid>` (net-keep.ts, storeOf). */
const NET_KEPT = "ossys-net-kept ";
/** The note of whose it all is, if there is one. */
const note = (): string | null => { try { return localStorage.getItem(ACCOUNT_KEY); } catch { return null; } };
/** Local storage cleared but for the notes kept and whose it was (synchronous: at the page's start, before anything reads it). */
function forgetLocal(): void {
  try {
    const kept = [...NOTES_KEPT, ACCOUNT_KEY].map((k) => [k, localStorage.getItem(k)] as const);
    localStorage.clear();
    for (const [k, v] of kept) if (v !== null) localStorage.setItem(k, v);
  } catch { /* nothing to clear */ }
}
const deleteDatabase = (name: string) => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });

/**
 * At the page's start, before anything reads what the browser kept: if the gate's cookie names another account than
 * the one this browser last ran OSSys as, or there is no note of one (a browser OSSys 1.3 left, which wrote none: its
 * last user's tokens and offline copy must not pass to whoever signs in first), what was left is forgotten first
 * (forgetAccount: its local storage at once, the rest by the promise, which the start waits for before any worker is
 * made). With no cookie (no gate, or offline after the cookie went) nothing is compared, so that a session that merely
 * ended loses nothing.
 */
export function forgetIfAnotherAccount(who: { name: string; uid: number } | undefined): Promise<void> {
  if (!who) return Promise.resolve();
  const now = `${who.name}:${who.uid}`;
  let was: string | null;
  try { was = localStorage.getItem(ACCOUNT_KEY); } catch { return Promise.resolve(); }
  if (was === now) return Promise.resolve();
  try { localStorage.setItem(ACCOUNT_KEY, now); } catch { /* not kept */ }
  return forgetAccount(true, was);
}

/**
 * The account this page runs as, `<name>:<uid>`, taken once at its start: the gate's cookie's, or with none (offline
 * after the cookie went) the one this browser last ran as; null where neither says (no gate).
 */
export function accountRunningAs(who: { name: string; uid: number } | undefined): string | null {
  if (who) return `${who.name}:${who.uid}`;
  try { return localStorage.getItem(ACCOUNT_KEY); } catch { return null; }
}

/**
 * Whether the gate's word on whose a session key is (`account` beside `key`, `<name>:<uid>` as its cookie gives them)
 * names another account than the one this page runs as. A gate that does not say, or a page that does not know, is
 * taken at its word, as before.
 */
export function keyIsAnothers(said: unknown, runningAs: string | null): boolean {
  return typeof said === "string" && runningAs !== null && said !== runningAs;
}

/**
 * The account's session key, kept in this page's memory for the session once the gate has given it, so that sealing and
 * opening (Edit's recovery copies, suspended sessions) reuse it rather than asking at each copy. Never written to any
 * store; dropped by forgetSessionKey (Log out, Restart, a key refused as another account's).
 */
let keptKey: Uint8Array | null = null;
let askingKey: Promise<Uint8Array | string> | null = null;
/** (Counted up by each forgetting, so that an answer still on its way then is not kept after it.) */
let keyEra = 0;
export function forgetSessionKey(): void { keptKey = null; keyEra++; }

/**
 * The session key: the one kept, else one asked of the gate by `ask` (a key, or why there is none and the gate's status),
 * asked once more if the gate answers 401 or 403 (a session renewed meanwhile). `fresh` (a kept key failed to open a
 * copy) drops the kept one and asks. Asks made together share one request.
 */
export function sessionKey(ask: () => Promise<{ key: Uint8Array } | { why: string; status?: number }>, fresh = false): Promise<Uint8Array | string> {
  if (fresh) keptKey = null;
  if (keptKey) return Promise.resolve(keptKey);
  return askingKey ??= (async () => {
    const era = keyEra;
    try {
      for (let tries = 0; ; tries++) {
        const got = await ask();
        if ("key" in got) {
          if (era === keyEra) keptKey = got.key;
          return got.key;
        }
        if ((got.status === 401 || got.status === 403) && tries === 0) continue;
        keptKey = null;
        return got.why;
      }
    } finally { askingKey = null; }
  })();
}

/**
 * Deletes what this browser kept of OSSys, the system's as well as the user's (an account no longer active): the
 * service worker and its caches (the offline copy, and the Net module's kept downloads), the private file system (the
 * image's blobs, the look, the cloud cache, host folders' stand-ins), IndexedDB (the storage tokens and folder handles)
 * and local storage. Each part is tried whatever the others do.
 */
export async function forgetEverything(): Promise<void> {
  const jobs: Promise<unknown>[] = [forgetAccount()];
  if ("serviceWorker" in navigator) jobs.push(navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))));
  if (typeof caches !== "undefined") jobs.push(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))));
  if (navigator.storage?.getDirectory) {
    jobs.push(navigator.storage.getDirectory().then(async (root) => {
      const names: string[] = [];
      for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      await Promise.all(names.map((name) => root.removeEntry(name, { recursive: true })));
    }));
  }
  if (typeof indexedDB !== "undefined" && indexedDB.databases) jobs.push(indexedDB.databases().then((all) => Promise.all(all.map((d) => d.name ?? "").filter(Boolean).map(deleteDatabase))));
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* nothing to clear */ }
  await Promise.allSettled(jobs);
}
