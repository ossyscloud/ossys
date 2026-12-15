// The page's half of CloudFS (and its note of 5 Dec 2026): where /home is kept, chosen in
// Configure's Storage section, which asks CloudFS; CloudFS asks the page, which does the connecting.
//
// Providers are listed once (`HOME_PROVIDERS` in packages/abi/src/cloud-files.ts); how each is connected here is
// its entry in CONNECTORS below. Two so far:
//
// Dropbox. The page is Dropbox's OAuth client (a public client with PKCE: no secret). Connecting opens Dropbox's
// own page in a window of the browser's, at once if the user has just acted (their click in Configure), otherwise
// after asking; Dropbox sends that window back to /oauth/callback.html, which hands the code to this page on the
// channel `ossys-oauth-redirect` (shared with the Net module's sign-ins) and closes. The page
// exchanges it for tokens. The refresh token is remembered in this browser ("remember this device", by
// design), in IndexedDB, encrypted under a key that cannot be read out (a non-extractable WebCrypto key in the
// same store): a script of the page can still use it, but its bytes cannot be copied out of the store as text.
// Access tokens go to CloudFS's worker, and to nothing else: no program sees one.
//
// A host folder (Chromium: showDirectoryPicker, read and write). Its handle is remembered in the same store; at the
// next visit the browser may want it allowed again, which only a click can do: /home then stays in memory, and the
// page asks (one question for it and the further folders below), as does the section's Reconnect. The handle goes
// to CloudFS's worker, which mounts it at /home through HostFS's tree; no program sees the handle.
//
// Further folders: the stored option storage.folders lists folders to be
// mounted at paths of the user's: memory volumes, Dropbox folders and host folders. A host folder is chosen by the
// browser's chooser (choose-from-host "mount", which a program such as Configure asks for) and kept here by a number,
// `mount:<number>`; the list, with the handles of those this browser has and whether the browser allows each now,
// goes to CloudFS whenever it or a permission changes, and CloudFS mounts them. Handles the list no longer names are
// forgotten at the next start.
//
// The user's Choices (the stored options) are not the page's business here: the Filer keeps them in /home/!Boot,
// through the filing system, and localStorage stays the copy the first screen is drawn from. (Until
// 6 Dec 2026 the page wrote /.config/ossys/choices.json itself; the Filer reads that once, into /home/!Boot.) Which
// provider holds /home, as the gate says, is the base record (base.ts).
//
// While anything waits to be saved the page shows "Saving to <provider>…", warns before the tab is closed, and
// holds Restart and Shutdown until it is saved (`flush`, ten seconds at most).
import type { BaseStore } from "./base.ts";
import {
  authorizeUrl, DROPBOX, DropboxError, exchangeCode, FOLDERS_OPTION, HOME_PROVIDERS, parseFolders, pkce, refreshTokens, revokeToken,
  type DropboxEndpoints, type DropboxTokens, type FromCloudFs, type HandedFolder, type StorageFolder, type ToCloudFs,
} from "@ossys/abi";

/** What the page needs of the desktop. */
export interface StorageUi {
  /** (`declined`: what follows the other button, where it matters: a cover waiting for /home then goes.) */
  ask(title: string, message: string, go: string, then: () => void, cancel?: string, declined?: () => void): void;
  tell(title: string, message: string): void;
  options(): [string, string][];
  /**
   * /home is not coming now (refused, offline, not allowed, a guest; `forgotten`: this browser remembers no connection at
   * all), and no question about it follows: the chooser's cover, waiting for it, goes (sessions.ts).
   */
  homeless?(forgotten: boolean): void;
}

/** Where the provider sends the browser back (one page for every sign-in). */
const CALLBACK = "/oauth/callback.html";
const CHANNEL = "ossys-oauth-redirect";
const DB = "ossys-storage", STORE = "tokens";
/** How long a connection waits for the provider's page to come back. */
const CONNECT_MS = 10 * 60_000;
/** A shutdown waits this long at most for what is being saved. */
const FLUSH_MS = 10_000;

/** What development builds may be told by a test (`localStorage["ossys-storage-dev"]`): a stand-in for Dropbox, and a folder of OPFS for a host folder. */
interface DevSettings extends Partial<DropboxEndpoints> { appKey?: string; folder?: string }
function dev(): DevSettings | null {
  if (!import.meta.env.DEV) return null;
  try { return JSON.parse(localStorage.getItem("ossys-storage-dev") ?? "null") as DevSettings | null; } catch { return null; }
}

/** The app key (configuration: VITE_OSSYS_DROPBOX_APP_KEY at build time), and where Dropbox is. In development a test may name a stand-in. */
function settings(): { appKey: string; endpoints: DropboxEndpoints } | null {
  const d = dev();
  if (d?.appKey) return { appKey: d.appKey, endpoints: { ...DROPBOX, notify: d.api ?? DROPBOX.notify, ...d } as DropboxEndpoints };
  const key = (import.meta.env as Record<string, string | undefined>).VITE_OSSYS_DROPBOX_APP_KEY;
  return key ? { appKey: key, endpoints: DROPBOX } : null;
}

/** The minimal part of Chromium's directory handles used here (as HostFS's). */
interface DirHandle {
  kind: "directory"; name: string;
  queryPermission?(o: { mode: string }): Promise<string>;
  requestPermission?(o: { mode: string }): Promise<string>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ getFile(): Promise<File>; createWritable(): Promise<{ write(data: BufferSource): Promise<void>; close(): Promise<void> }> }>;
}
type Picker = (o: { mode: string; id?: string }) => Promise<DirHandle>;

/** The browser's folder chooser: Chromium's own; in development, a test's folder of OPFS in its place. */
function picker(): Picker | null {
  const d = dev();
  if (d?.folder) return async () => (await navigator.storage.getDirectory() as unknown as DirHandle).getDirectoryHandle(d.folder!, { create: true });
  const own = (window as Window & { showDirectoryPicker?: Picker }).showDirectoryPicker;
  return own ? (o) => own.call(window, o) : null;
}

/** IndexedDB, the few calls used. */
function store<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const r = act(db.transaction(STORE, mode).objectStore(STORE));
      r.onsuccess = () => { done(r.result); db.close(); };
      r.onerror = () => { fail(r.error); db.close(); };
    };
  });
}

/** What is remembered of a Dropbox connection: whose, and the refresh token, sealed. */
interface Remembered { account: string; name: string; key: CryptoKey; iv: Uint8Array; sealed: ArrayBuffer }
/** What is remembered of a folder: its handle and name. */
interface KeptFolder { handle: DirHandle; name: string }

async function remember(tokens: DropboxTokens, name: string): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(tokens.refresh ?? ""));
  await store("readwrite", (s) => s.put({ account: tokens.account, name, key, iv, sealed } satisfies Remembered, "dropbox"));
}
async function remembered(): Promise<{ account: string; name: string; refresh: string } | null> {
  try {
    const r = await store("readonly", (s) => s.get("dropbox")) as Remembered | undefined;
    if (!r) return null;
    const refresh = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv as Uint8Array<ArrayBuffer> }, r.key, r.sealed));
    return refresh ? { account: r.account, name: r.name, refresh } : null;
  } catch { return null; }
}
const keptFolder = async (): Promise<KeptFolder | null> => {
  try { const f = await store("readonly", (s) => s.get("folder")) as KeptFolder | undefined; return f?.handle ? f : null; } catch { return null; }
};
const forget = (what: string) => store("readwrite", (s) => s.delete(what)).catch(() => {});
/** A further folder's handle, by its number. */
const keptMount = async (id: string): Promise<KeptFolder | null> => {
  try { const f = await store("readonly", (s) => s.get(`mount:${id}`)) as KeptFolder | undefined; return f?.handle ? f : null; } catch { return null; }
};

/** Whether the browser lets the page use a folder now ("granted"), would ask ("prompt"), or will not. OPFS's own folders need no asking. */
const allowedNow = async (h: DirHandle, mode = "readwrite") => (await h.queryPermission?.({ mode }).catch(() => "prompt")) ?? "granted";
const allow = async (h: DirHandle, mode = "readwrite") => (await h.requestPermission?.({ mode }).catch(() => "denied")) ?? "granted";

/** A guest (the gate's `ossys-who` cookie names `guest`): no storage at all. */
const guest = () => new RegExp(`(?:^|;\\s*)${location.protocol === "https:" ? "__Host-" : ""}ossys-who=guest:`).test(document.cookie);

const activeNow = () => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? false;
const nameOf = (id: string) => HOME_PROVIDERS.find((p) => p.id === id)?.name ?? id;

/** How the page connects each provider (the table's entries that connect: HOME_PROVIDERS). */
interface Connector {
  /** Whether this page can connect it at all. */
  ready(): boolean;
  /** Connected again by what this browser remembers: true if it remembers one (a connection then follows, or is asked for). */
  resume(): Promise<boolean>;
  /** Connected by the user's choice (their click in Configure, or a box's button). */
  connect(): Promise<void>;
  /** Forgotten by this browser. */
  disconnect(): Promise<void>;
}

const MB = 1024 * 1024;
/** Megabytes for the saving notice: a decimal place under ten. */
const megabytes = (bytes: number): string => (bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0);

export class Storage {
  readonly #ui: StorageUi;
  readonly #base: BaseStore;
  #port: MessagePort | null = null;
  #suggested = "";
  /** The provider connected on this page ("" none). */
  #provider = "";
  #access: DropboxTokens | null = null;
  #refresh: string | null = null;
  #name = "";
  /** Whose connection this browser remembers (for the copy kept here, offline). */
  #kept = "";
  #renewing: Promise<void> | null = null;
  /** The folder of the computer that is /home (or is remembered for it, not yet allowed again). */
  #folder: KeptFolder | null = null;
  #pending = 0;
  /** Since the notice last appeared: what is left and what there has been to save, in items and in bytes of files. */
  #left = { items: 0, bytes: 0 };
  #all = { items: 0, bytes: 0 };
  #waiting = false;
  /** Whether this browser remembered a connection at the start (null until CloudFS has asked), and whether the user was asked to connect the gate's provider. */
  #remembered: boolean | null = null;
  #offered = false;
  #flushes = new Map<number, () => void>();
  #flushId = 0;
  /** The further folders as last handed to CloudFS (the option's text), and the host folders chosen this session not yet in it. */
  #foldersText: string | null = null;
  readonly #chosenNow = new Set<string>();
  #pruned = false;
  /** Host folders the browser wants allowed again: asked once, in one question, at the first screen. */
  #toAllow: { name: string; at: string }[] = [];
  #allowTimer: ReturnType<typeof setTimeout> | null = null;
  #askedAllow = false;
  readonly #indicator = document.getElementById("saving");
  readonly #connectors: Record<string, Connector>;

  constructor(ui: StorageUi, base: BaseStore) {
    this.#ui = ui;
    this.#base = base;
    this.#suggested = base.cached().home;
    // (Closing the tab while something is still to be saved: the browser asks the user.)
    window.addEventListener("beforeunload", (e) => { if (this.#pending > 0) e.preventDefault(); });
    this.#connectors = {
      dropbox: {
        ready: () => settings() !== null,
        resume: () => this.#resumeDropbox(),
        connect: () => this.#connectDropbox(),
        disconnect: () => this.#disconnectDropbox(),
      },
      folder: {
        ready: () => picker() !== null,
        resume: () => this.#resumeFolder(),
        connect: () => this.#connectFolder(),
        disconnect: async () => { this.#folder = null; await forget("folder"); },
      },
    };
  }

  /** CloudFS's worker has started (again): the port to it. */
  attach(port: MessagePort): void {
    this.#port?.close();
    this.#port = port;
    port.onmessage = (e: MessageEvent<FromCloudFs>) => void this.#heard(e.data);
    // (A CloudFS started afresh while connected is handed the connection again; it then does not resume by itself.)
    if (this.#access) this.#post({ op: "token", token: this.#access.access, account: this.#access.account, name: this.#name, endpoints: settings()!.endpoints });
    else if (this.#provider === "folder" && this.#folder) this.#post({ op: "folder", handle: this.#folder.handle, name: this.#folder.name });
    this.#hello();
    this.#foldersText = null;
    void this.#sendFolders();
  }

  /** The provider connected on this page ("" none), and the bytes of files still to save to it. */
  get provider(): string { return this.#provider; }
  get unsavedBytes(): number { return this.#pending > 0 ? this.#left.bytes : 0; }
  /** For a suspend's or a resume's card, while one is up: how many wait to be saved and their bytes; bytes fetched. */
  onSaving: ((pending: number, bytes: number) => void) | null = null;
  onFetched: ((bytes: number) => void) | null = null;
  /** A resume's card is up (or has gone): CloudFS tells the bytes it fetches meanwhile. */
  watchFetching(on: boolean): void { this.#post({ op: "fetching", on }); }

  /** The first screen is up: the base record is asked which provider this user's is (the gate's word; none without a gate). */
  shown(): void {
    void this.#base.refresh().then((base) => { if (base) { this.#suggested = base.home; this.#hello(); this.#offerHome(); } });
  }

  /**
   * A new browser: the base record names where /home is kept, but this browser remembers no
   * connection to it (the first sign-in here, or one forgotten). Once both are known, after the first screen, the page
   * asks once, in a box of its own: its button is the click the provider's page (or the folder chooser) needs. The
   * token or handle is then kept in this browser alone, as any connection's is; it is never sent to a server of ours.
   * Once connected, CloudFS mounts /home and the Filer goes on as for a returning browser (/home/!Boot). Not now:
   * /home stays in memory, Configure's Storage section says Reconnect, and connecting there later does the same.
   */
  #offerHome(): void {
    const c = this.#connectors[this.#suggested];
    if (this.#offered || this.#remembered !== false || this.#provider || guest() || !c?.ready()) return;
    this.#offered = true;
    const name = nameOf(this.#suggested);
    if (this.#suggested === "folder") {
      // (A host folder chosen in another browser cannot be reached from this one: the user may choose it, or another, here.)
      this.#none("reconnect", "folder", undefined, true);
      this.#ui.ask("Your home", "Your home is kept in a host folder, which this browser has not been given. Choose that folder on this computer? (Configure's Storage section can do it later.)",
        "Choose...", () => void c.connect(), "Not now");
      return;
    }
    this.#none("reconnect", this.#suggested, undefined, true);
    this.#ui.ask("Your home", `Your home is kept in ${name}. Connect this browser to it?`, "Connect", () => void c.connect(), "Not now");
  }

  #hello(): void {
    const ready = guest() ? [] : Object.entries(this.#connectors).filter(([, c]) => c.ready()).map(([id]) => id);
    this.#post({ op: "hello", suggested: this.#suggested, ready, guest: guest() });
  }
  #post(m: ToCloudFs): void { this.#port?.postMessage(m); }
  /** (`asking`: a question about it follows at once, or after a moment, as a host folder's to allow again.) */
  #none(why: "reconnect" | "offline" | "none" | "cancelled", provider = "dropbox", name?: string, asking = false): void {
    this.#post({ op: "no-token", why, account: this.#access?.account ?? this.#kept, endpoints: settings()?.endpoints ?? DROPBOX, provider, ...(name ? { name } : {}) });
    if (!asking) this.#ui.homeless?.(why === "none");
  }

  async #heard(m: FromCloudFs): Promise<void> {
    if (m.op === "connect") {
      if (guest()) return this.#none("cancelled", m.provider || "dropbox");
      if (m.remembered) {
        for (const c of Object.values(this.#connectors)) if (c.ready() && await c.resume()) { this.#remembered = true; return; }
        this.#remembered = false;
        this.#none("none");
        return this.#offerHome();
      }
      const c = this.#connectors[m.provider];
      return c?.ready() ? c.connect() : this.#none("cancelled", m.provider);
    }
    if (m.op === "token-please") return this.#renew(m.stale);
    if (m.op === "disconnect") {
      const c = this.#connectors[m.provider || this.#provider];
      this.#provider = "";
      return c?.disconnect();
    }
    if (m.op === "saving") {
      this.#pending = m.pending;
      // (What is added while saving goes on raises the total; all saved, the next notice counts from nothing.)
      if (m.pending === 0) this.#all = { items: 0, bytes: 0 };
      else {
        this.#all.items += Math.max(0, m.pending - this.#left.items);
        this.#all.bytes += Math.max(0, m.bytes - this.#left.bytes);
      }
      this.#left = { items: m.pending, bytes: m.bytes };
      this.#waiting = m.waiting;
      if (m.failed.length) this.#ui.tell("Storage", `These could not be saved to ${nameOf(this.#provider)}:\n\n${m.failed.join("\n")}`);
      this.onSaving?.(m.pending, m.bytes);
      return this.#show();
    }
    if (m.op === "flushed") { this.#flushes.get(m.id)?.(); this.#flushes.delete(m.id); }
    if (m.op === "fetched") this.onFetched?.(m.bytes);
  }

  /**
   * "Saving to <provider>…" while anything waits, with how far it has got: items once there are several, bytes once
   * there is a megabyte, and a bar along its foot. "Waiting to save" while nothing can be sent.
   */
  #show(): void {
    const busy = this.#pending > 0;
    const el = this.#indicator;
    if (!el) return;
    if (busy) {
      const { items, bytes } = this.#all;
      const parts: string[] = [];
      if (items > 1) parts.push(`${items - this.#left.items} of ${items}`);
      if (bytes >= MB) parts.push(`${megabytes(bytes - this.#left.bytes)} of ${megabytes(bytes)} MB`);
      const text = `${this.#waiting ? "Waiting to save" : "Saving"} to ${nameOf(this.#provider || "dropbox")}…${parts.length ? ` ${parts.join(" · ")}` : ""}`;
      if (el.textContent !== text) el.textContent = text;
      const done = bytes >= MB ? 1 - this.#left.bytes / bytes : items > 1 ? 1 - this.#left.items / items : 0;
      el.style.setProperty("--done", `${Math.round(done * 100)}%`);
    }
    el.hidden = !busy;
  }

  /** Connected (the Filer reads the user's Choices from /home/!Boot once CloudFS says /home is online). */
  #connected(provider: string): void {
    this.#provider = provider;
  }

  // --- Dropbox ------------------------------------------------------------------------------------------

  /** At start-up: connected again by what this browser remembers, if anything. */
  async #resumeDropbox(): Promise<boolean> {
    const s = settings();
    const kept = s ? await remembered() : null;
    if (!s || !kept) return false;
    this.#refresh = kept.refresh;
    this.#name = kept.name;
    this.#kept = kept.account;
    await this.#renew();
    return true;
  }

  /** A new access token from the refresh token, to CloudFS (or why there is none). */
  #renew(stale?: string): Promise<void> {
    if (this.#access && this.#access.access !== stale && this.#access.expires > Date.now() + 60_000) {
      this.#post({ op: "token", token: this.#access.access, account: this.#access.account, name: this.#name, endpoints: settings()!.endpoints });
      return Promise.resolve();
    }
    return this.#renewing ??= (async () => {
      const s = settings();
      if (!s || !this.#refresh) return this.#none("reconnect", "dropbox", this.#name);
      try {
        const t = await refreshTokens(fetch, s.endpoints, s.appKey, this.#refresh);
        this.#took(t);
      } catch (e) {
        this.#none(e instanceof DropboxError && e.kind === "auth" ? "reconnect" : "offline", "dropbox", this.#name);
      }
    })().finally(() => { this.#renewing = null; });
  }

  #took(t: DropboxTokens): void {
    this.#access = t;
    this.#post({ op: "token", token: t.access, account: t.account, name: this.#name, endpoints: settings()!.endpoints });
    this.#connected("dropbox");
  }

  /** Connecting: Dropbox's own page, in a window of the browser's; its answer comes back by the callback page. */
  async #connectDropbox(): Promise<void> {
    const s = settings();
    if (!s) return this.#none("cancelled");
    const { verifier, challenge } = await pkce();
    const state = `ossys-storage-${crypto.randomUUID()}`;
    const redirect = new URL(CALLBACK, location.href).href;
    const url = authorizeUrl(s.endpoints, s.appKey, redirect, challenge, state);
    const channel = new BroadcastChannel(CHANNEL);
    let ended = false;
    const end = (why?: "cancelled") => { if (ended) return; ended = true; channel.close(); clearTimeout(timer); if (why) this.#none(why); };
    const timer = setTimeout(() => end("cancelled"), CONNECT_MS);
    channel.onmessage = (e: MessageEvent<{ state?: string; query?: string }>) => {
      if (e.data?.state !== state) return;
      end();
      const q = new URLSearchParams(e.data.query ?? "");
      const code = q.get("code");
      if (!code) return this.#none("cancelled");
      void (async () => {
        try {
          const t = await exchangeCode(fetch, s.endpoints, s.appKey, code, verifier, redirect);
          this.#refresh = t.refresh ?? null;
          this.#name = await this.#whoIs(s.endpoints, t.access);
          if (t.refresh) await remember(t, this.#name).catch(() => {});
          this.#took(t);
        } catch {
          this.#none("cancelled");
        }
      })();
    };
    const go = () => { if (!window.open(url, "ossys-storage", "popup,width=640,height=760")) end("cancelled"); };
    // (At once within the user's click in Configure; otherwise the page asks first, and that button is the gesture.)
    if (activeNow()) go();
    else this.#ui.ask("Connect Dropbox", "OSSys asks to connect your Dropbox: its own page opens in a new window, where you allow OSSys its folder, Apps/OSSys. That folder is then /home.", "Connect...", go);
  }

  /** Who is connected, as Dropbox says: "Name <address>". */
  async #whoIs(endpoints: DropboxEndpoints, token: string): Promise<string> {
    try {
      const r = await fetch(`${endpoints.api}/2/users/get_current_account`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "null" });
      const who = await r.json() as { name?: { display_name?: string }; email?: string };
      return [who.name?.display_name, who.email ? `<${who.email}>` : ""].filter(Boolean).join(" ");
    } catch { return ""; }
  }

  async #disconnectDropbox(): Promise<void> {
    const s = settings();
    if (this.#access && s) await revokeToken(fetch, s.endpoints, this.#access.access);
    this.#access = null;
    this.#refresh = null;
    this.#name = "";
    this.#kept = "";
    await forget("dropbox");
  }

  // --- A host folder as /home ---------------------------------------------------------------------------

  /** The folder remembered, if any: used at once if the browser still allows it, otherwise the user is asked (only a click can allow it). */
  async #resumeFolder(): Promise<boolean> {
    const kept = await keptFolder();
    if (!kept) return false;
    this.#folder = kept;
    if (await allowedNow(kept.handle) === "granted") { this.#useFolder(kept); return true; }
    // (/home stays in memory meanwhile: Configure's Storage section says Reconnect, which asks the same.)
    this.#none("reconnect", "folder", kept.name, true);
    this.#wantAllowed({ name: kept.name, at: "/home" });
    return true;
  }

  /** Within a click: the browser asked to allow the remembered folder again. */
  async #allowAgain(kept: KeptFolder): Promise<void> {
    if (await allow(kept.handle) === "granted") this.#useFolder(kept);
    else this.#none("reconnect", "folder", kept.name);
  }

  #useFolder(f: KeptFolder): void {
    this.#folder = f;
    this.#post({ op: "folder", handle: f.handle, name: f.name });
    this.#connected("folder");
  }

  /** Connecting a folder: the one remembered, allowed again; or one the user chooses, for reading and writing. */
  async #connectFolder(): Promise<void> {
    const kept = this.#folder ?? await keptFolder();
    const pick = picker();
    if (!pick) return this.#none("cancelled", "folder");
    const go = kept ? () => void this.#allowAgain(kept) : () => {
      void pick({ mode: "readwrite", id: "ossys-home" }).then(async (handle) => {
        const f = { handle, name: handle.name };
        await store("readwrite", (s) => s.put(f, "folder")).catch(() => {});
        this.#useFolder(f);
      }).catch(() => this.#none("cancelled", "folder"));
    };
    if (activeNow()) return go();
    this.#ui.ask("Your folder", kept ? `Allow OSSys to use the host folder '${kept.name}' again, as /home?`
      : "OSSys asks for a host folder to keep /home in: the browser's chooser opens, and the folder you choose is then /home, read and written there.",
      kept ? "Allow" : "Choose...", go, kept ? "Not now" : "Cancel");
  }

  // --- Further folders ----------------------------------------------------------------------------------

  /** A host folder chosen to be mounted (choose-from-host "mount"): kept by a number of its own, which the chooser's program is told. */
  async chooseFolder(writable: boolean): Promise<{ id: string; name: string } | null> {
    const pick = picker();
    if (!pick) {
      this.#ui.tell("Storage", "This browser cannot mount a host folder: Chrome, Edge and other Chromium browsers can. Upload on the Filer's menu brings files in instead.");
      return null;
    }
    try {
      const handle = await pick({ mode: writable ? "readwrite" : "read", id: "ossys-folders" });
      const id = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
      await store("readwrite", (s) => s.put({ handle, name: handle.name } satisfies KeptFolder, `mount:${id}`));
      this.#chosenNow.add(id);
      return { id, name: handle.name };
    } catch { return null; }
  }

  /** The list as the option has it now. */
  #folders(): StorageFolder[] { return parseFolders(this.#ui.options().find(([n]) => n === FOLDERS_OPTION)?.[1] ?? ""); }

  /** The list to CloudFS, each host folder with its handle (if this browser has it) and whether the browser allows it now. */
  async #sendFolders(): Promise<void> {
    const text = this.#ui.options().find(([n]) => n === FOLDERS_OPTION)?.[1] ?? "";
    this.#foldersText = text;
    const list = parseFolders(text);
    const handed: HandedFolder[] = [];
    for (const f of list) {
      if (f.kind !== "folder") { handed.push({ ...f, allowed: true }); continue; }
      const kept = guest() ? null : await keptMount(f.source);
      if (!kept) { handed.push({ ...f, allowed: false }); continue; }
      const allowed = await allowedNow(kept.handle, f.writable ? "readwrite" : "read") === "granted";
      handed.push({ ...f, handle: kept.handle, allowed });
      if (!allowed) this.#wantAllowed({ name: f.name || kept.name, at: f.path });
    }
    if (text !== this.#foldersText) return; // (the list changed meanwhile: its own sending follows)
    this.#post({ op: "folders", list: handed });
    if (!this.#pruned) { this.#pruned = true; void this.#prune(list); }
  }

  /** Host folders' handles that the list no longer names (nor were chosen just now) are forgotten. */
  async #prune(list: StorageFolder[]): Promise<void> {
    // (Folders connected under /host before 5 Dec 2026 were remembered in a store of their own, which is let go.)
    try { indexedDB.deleteDatabase("ossys-host"); } catch { /* no IndexedDB here */ }
    try {
      const keys = await store("readonly", (s) => s.getAllKeys());
      const named = new Set(list.filter((f) => f.kind === "folder").map((f) => `mount:${f.source}`));
      for (const key of keys) if (typeof key === "string" && key.startsWith("mount:") && !named.has(key) && !this.#chosenNow.has(key.slice(6))) await forget(key);
    } catch { /* nothing kept */ }
  }

  /** A host folder the browser wants allowed again: one question at the first screen for them all (only a click can allow them). */
  #wantAllowed(f: { name: string; at: string }): void {
    if (this.#askedAllow || this.#toAllow.some((t) => t.at === f.at)) return;
    this.#toAllow.push(f);
    if (this.#allowTimer) return;
    this.#allowTimer = setTimeout(() => {
      this.#allowTimer = null;
      this.#askedAllow = true;
      const which = this.#toAllow.map((t) => `'${t.name}' (${t.at === "/home" ? "as /home" : `at ${t.at}`})`);
      const home = this.#toAllow.some((t) => t.at === "/home");
      this.#toAllow = [];
      this.#ui.ask("Your host folders", which.length === 1 ? `Allow OSSys to use the host folder ${which[0]} again?`
        : `Allow OSSys to use these host folders again?\n\n${which.join("\n")}`, "Allow", () => this.allowFolders(), "Not now", home ? () => this.#ui.homeless?.(false) : undefined);
    }, 400);
  }

  /** Within a click: the browser asked to allow every host folder it wants allowed again (/home's among them), then the list to CloudFS again. */
  allowFolders(): void {
    void (async () => {
      if (this.#folder && this.#provider !== "folder") await this.#allowAgain(this.#folder);
      for (const f of this.#folders()) {
        if (f.kind !== "folder") continue;
        const kept = await keptMount(f.source);
        const mode = f.writable ? "readwrite" : "read";
        if (kept && await allowedNow(kept.handle, mode) !== "granted") await allow(kept.handle, mode);
      }
      this.#foldersText = null;
      await this.#sendFolders();
    })();
  }

  /** Every option stored: the further folders handed to CloudFS again if their list changed. */
  optionsStored(options: [string, string][]): void {
    if ((options.find(([n]) => n === FOLDERS_OPTION)?.[1] ?? "") !== this.#foldersText) void this.#sendFolders();
  }

  /** Before a restart or a shutdown: what waits is saved (ten seconds at most). */
  flush(): Promise<void> {
    if (this.#pending === 0 || !this.#port) return Promise.resolve();
    const id = ++this.#flushId;
    const files = new Promise<void>((done) => { this.#flushes.set(id, done); this.#post({ op: "flush", id }); });
    return Promise.race([files, new Promise<void>((done) => setTimeout(done, FLUSH_MS))]);
  }
}
