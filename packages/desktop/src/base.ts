// The base record: what must be known of a user before /home exists, which is only where /home is
// kept. Everything else of theirs (the time zone and the network's settings included) is in /home/!Boot, read once
// /home is connected. The record is the gate's: its account (login name, email address, credential: the name and
// address already reach the page as `ossys-who` and whoami) and the provider of /home (`user_storage`, which
// GET /gate/api/storage says). Later, on a server of OSSys's own, the same interface reads a fuller answer.
//
// What this browser itself remembers of the connection (the Dropbox token, the folder handle) stays in IndexedDB
// `ossys-storage` (storage.ts): it is per browser, not the user's.

/** The base record: the provider that holds /home ("" when nothing is said: the user chooses). */
export interface Base { home: string }

export interface BaseStore {
  /** What is known now, with no wait. */
  cached(): Base;
  /** Asked again (after the first screen, never awaited): null when there is no answer (no gate, offline). */
  refresh(): Promise<Base | null>;
}

/** The gate's word: GET /gate/api/storage, one word, `{"provider": ...}`; a 404 where there is no gate. The dev server has none, and is never asked (a test may stand in for it). */
export function gateBase(): BaseStore {
  let known: Base = { home: "" };
  return {
    cached: () => known,
    async refresh() {
      if (import.meta.env.DEV) {
        // (A test may stand in for the gate's word: `home` in localStorage["ossys-storage-dev"].)
        try {
          const home = (JSON.parse(localStorage.getItem("ossys-storage-dev") ?? "null") as { home?: unknown } | null)?.home;
          return typeof home === "string" ? (known = { home }) : null;
        } catch { return null; }
      }
      try {
        const r = await fetch("/gate/api/storage", { credentials: "same-origin" });
        if (!r.ok) return null;
        const said = await r.json() as { provider?: unknown };
        if (typeof said.provider !== "string") return null;
        known = { home: said.provider };
        return known;
      } catch { return null; }
    },
  };
}
