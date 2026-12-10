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

/**
 * Deletes what this browser kept of OSSys: the service worker and its caches (the offline copy, and the Net module's
 * kept downloads), the private file system (the image's blobs, the look, the cloud cache, host folders' stand-ins),
 * IndexedDB (the storage tokens and folder handles) and local storage. Each part is tried whatever the others do.
 */
export async function forgetEverything(): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  if ("serviceWorker" in navigator) jobs.push(navigator.serviceWorker.getRegistrations().then((all) => Promise.all(all.map((r) => r.unregister()))));
  if (typeof caches !== "undefined") jobs.push(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))));
  if (navigator.storage?.getDirectory) {
    jobs.push(navigator.storage.getDirectory().then(async (root) => {
      const names: string[] = [];
      for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      await Promise.all(names.map((name) => root.removeEntry(name, { recursive: true })));
    }));
  }
  if (typeof indexedDB !== "undefined") {
    const remove = (name: string) => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    jobs.push((indexedDB.databases ? indexedDB.databases().then((all) => all.map((d) => d.name ?? "")) : Promise.resolve([] as string[]))
      .then((names) => Promise.all([...new Set([...names, "ossys-storage"])].filter(Boolean).map(remove))));
  }
  try { localStorage.clear(); sessionStorage.clear(); } catch { /* nothing to clear */ }
  await Promise.allSettled(jobs);
}
