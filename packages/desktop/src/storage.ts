// The page's half of CloudFS (and its note of 5 Dec 2026): where /home is kept, chosen in
// Configure's Storage section, which asks CloudFS; CloudFS asks the page, which does the connecting.
//
// Providers are listed once (`HOME_PROVIDERS` in packages/abi/src/cloud-files.ts); how each is connected here is
// its entry in the connectors below: the cloud providers alike (CLOUDS), and a host folder.
//
// Dropbox, Google Drive and OneDrive. The page is the provider's OAuth client (a public client with PKCE; Google also
// asks for its web client's secret: behind a sign-in gate that holds the user's own Google client, the gate's token
// exchange adds it, so it never reaches the page; otherwise configuration gives one, or names a token exchange of the
// site's own). Connecting opens the provider's own page in a window of the browser's, at once if the user has just
// acted (their click in Configure), otherwise after asking; the provider sends that window back to
// /oauth/callback.html, which hands the code to this page on the
// channel `ossys-oauth-redirect` (shared with the Net module's sign-ins) and closes. The page
// exchanges it for tokens. The refresh token is remembered in this browser ("remember this device", by
// design), in IndexedDB, encrypted under a key that cannot be read out (a non-extractable WebCrypto key in the
// same store): a script of the page can still use it, but its bytes cannot be copied out of the store as text.
// Access tokens go to CloudFS's worker, and to nothing else: no program sees one. Each provider is a connection of its
// own, its tokens remembered under its word: the one that holds /home, and any connected for further folders only
// (remembered as such, so never taken for /home at the next start), which CloudFS asks for when a folder of it is wanted.
//
// An S3-compatible bucket is connected by keys, not a provider's page: Configure's Storage section takes its settings
// and secret key, CloudFS tests them (`use-keys`) and hands them here (`keys`), and the page keeps them as another
// provider's refresh token (in IndexedDB, under the same non-extractable key; never in /home's Choices, never at the
// gate), handing them to CloudFS as the connection's token, which never expires. A new browser asks for them again.
//
// A host folder (Chromium: showDirectoryPicker, read and write). Its handle is remembered in the same store; at the
// next visit the browser may want it allowed again, which only a click can do: /home then stays in memory, and the
// page asks (one question for it and the further folders below), as does the section's Reconnect. The handle goes
// to CloudFS's worker, which mounts it at /home through HostFS's tree; no program sees the handle.
//
// Further folders: the stored option storage.folders lists folders to be
// mounted at paths of the user's: memory volumes, cloud providers' folders and host folders. A host folder is chosen by the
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
import { GATE_GDRIVE_TOKEN, type BaseStore } from "./base.ts";
import { sandboxOrigin } from "./sandbox.ts";
import {
  CloudError, DROPBOX, dropboxOAuth, FOLDERS_OPTION, KEEP_WAITING_OPTION, GDRIVE, GDRIVE_SCOPES, gdriveOAuth, HOME_PROVIDERS, ONEDRIVE, onedriveOAuth, parseFolders, pkce,
  type CloudClient, type CloudEndpoints, type CloudOAuth, type CloudTokens, type DropboxEndpoints, type FromCloudFs, type HandedFolder, type StorageFolder, type ToCloudFs,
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

/** A stand-in for a provider that names its client and its endpoints (Google Drive's or OneDrive's, in development). */
interface DevCloud extends Partial<CloudEndpoints> { clientId?: string }
/**
 * What development builds may be told by a test (`localStorage["ossys-storage-dev"]`): a stand-in for Dropbox (its
 * endpoints and `appKey` at the top), for Google Drive (`gdrive`) and OneDrive (`onedrive`), and a folder of OPFS for a host folder.
 */
interface DevSettings extends Partial<DropboxEndpoints> { appKey?: string; folder?: string; gdrive?: DevCloud; onedrive?: DevCloud }
function dev(): DevSettings | null {
  if (!import.meta.env.DEV) return null;
  try { return JSON.parse(localStorage.getItem("ossys-storage-dev") ?? "null") as DevSettings | null; } catch { return null; }
}

/** A cloud provider as this page connects it: its OAuth, this OSSys's registration, where it is, and what Connect's box says. */
interface Cloud { oauth: CloudOAuth; client: CloudClient; endpoints: CloudEndpoints; asks: string }
const env = (name: string) => (import.meta.env as Record<string, string | undefined>)[name] || undefined;

/**
 * The Google client the sign-in gate holds for this user (its id; the gate adds the secret to every token request, at
 * GATE_GDRIVE_TOKEN): as the gate last said, or as a connection remembered here was made with ("" none known).
 */
let gateGoogle = "";

/**
 * Each cloud provider's settings, from configuration at build time (VITE_OSSYS_DROPBOX_APP_KEY; VITE_OSSYS_GDRIVE_CLIENT_ID,
 * with VITE_OSSYS_GDRIVE_CLIENT_SECRET or VITE_OSSYS_GDRIVE_TOKEN_URL, and VITE_OSSYS_GDRIVE_SCOPE; VITE_OSSYS_ONEDRIVE_CLIENT_ID
 * and VITE_OSSYS_ONEDRIVE_TENANT); Google's by the gate first, where it holds the user's own client; null where this
 * OSSys is not set up for it. In development a test may name a stand-in.
 */
const CLOUDS: Record<string, () => Cloud | null> = {
  dropbox() {
    const d = dev(), asks = "OSSys asks to connect your Dropbox: its own page opens in a new window, where you allow OSSys its folder, Apps/OSSys. That folder is then /home.";
    if (d?.appKey) return { oauth: dropboxOAuth, client: { id: d.appKey }, endpoints: { ...DROPBOX, notify: d.api ?? DROPBOX.notify, ...d } as DropboxEndpoints, asks };
    const key = env("VITE_OSSYS_DROPBOX_APP_KEY");
    return key ? { oauth: dropboxOAuth, client: { id: key }, endpoints: DROPBOX, asks } : null;
  },
  gdrive() {
    const d = dev()?.gdrive, scope = env("VITE_OSSYS_GDRIVE_SCOPE") === "drive" ? GDRIVE_SCOPES.drive : GDRIVE_SCOPES.file;
    const asks = "OSSys asks to connect your Google Drive: Google's own page opens in a new window, where you allow OSSys the files it makes there. Its folder OSSys, at the top of your My Drive, is then /home.";
    if (d?.clientId) return { oauth: gdriveOAuth, client: { id: d.clientId, scope }, endpoints: { ...GDRIVE, ...d } as CloudEndpoints, asks };
    if (gateGoogle) return { oauth: gdriveOAuth, client: { id: gateGoogle, scope }, endpoints: { ...GDRIVE, token: GATE_GDRIVE_TOKEN }, asks };
    const id = env("VITE_OSSYS_GDRIVE_CLIENT_ID"), secret = env("VITE_OSSYS_GDRIVE_CLIENT_SECRET"), token = env("VITE_OSSYS_GDRIVE_TOKEN_URL");
    return id ? { oauth: gdriveOAuth, client: { id, scope, ...(secret ? { secret } : {}) }, endpoints: { ...GDRIVE, ...(token ? { token } : {}) }, asks } : null;
  },
  onedrive() {
    const d = dev()?.onedrive;
    const asks = "OSSys asks to connect your OneDrive: Microsoft's own page opens in a new window, where you allow OSSys your files. Its folder Apps/OSSys in your OneDrive is then /home.";
    if (d?.clientId) return { oauth: onedriveOAuth, client: { id: d.clientId }, endpoints: { ...ONEDRIVE, ...d } as CloudEndpoints, asks };
    const id = env("VITE_OSSYS_ONEDRIVE_CLIENT_ID"), tenant = env("VITE_OSSYS_ONEDRIVE_TENANT");
    return id ? { oauth: onedriveOAuth, client: { id, ...(tenant ? { tenant } : {}) }, endpoints: ONEDRIVE, asks } : null;
  },
};

/**
 * The buckets (their accounts: endpoint, bucket and folder) this browser has kept the user's files in: one not among them
 * is asked about once before it becomes the storage. In the page's own storage, which no program reaches.
 */
const KEYED_USED = "ossys-storage-keyed";
const usedKeyed = (): string[] => { try { const v = JSON.parse(localStorage.getItem(KEYED_USED) ?? "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
const useKeyed = (account: string) => { const was = usedKeyed(); if (!was.includes(account)) localStorage.setItem(KEYED_USED, JSON.stringify([...was, account].slice(-50))); };

/** The providers connected by keys typed in Configure (STORAGE_KINDS' `connects: "keys"`): their settings are the token. */
const KEYED = new Set(["s3"]);
/** A provider's endpoints as CloudFS is told them (a keyed provider's are in its settings). */
const endpointsOf = (id: string): CloudEndpoints => KEYED.has(id) ? { authorize: "", api: "" } : CLOUDS[id]?.()?.endpoints ?? DROPBOX;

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

/**
 * What is remembered of a cloud provider's connection (under its word): whose, and the refresh token, sealed; whether it
 * holds /home (absent: it does, as every one remembered before folders could be another provider's), and the gate's
 * Google client it was made with, if it was.
 */
interface Remembered { account: string; name: string; key: CryptoKey; iv: Uint8Array; sealed: ArrayBuffer; home?: boolean; gateClient?: string }
/**
 * A cloud provider's connection on this page: its access token (null until had), the refresh token, who (`name`, and the
 * account's id as last known, `kept`), a renewal under way, whether it holds /home, and the gate's Google client it was
 * made with.
 */
interface Conn { access: CloudTokens | null; refresh: string | null; name: string; kept: string; renewing: Promise<void> | null; home: boolean; gateClient?: string }
/** What is remembered of a folder: its handle and name. */
interface KeptFolder { handle: DirHandle; name: string }

async function remember(provider: string, c: { account: string; refresh: string; name: string; home: boolean; gateClient?: string }): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(c.refresh));
  await store("readwrite", (s) => s.put({ account: c.account, name: c.name, key, iv, sealed, home: c.home, ...(c.gateClient ? { gateClient: c.gateClient } : {}) } satisfies Remembered, provider));
}
async function remembered(provider: string): Promise<{ account: string; name: string; refresh: string; home: boolean; gateClient?: string } | null> {
  try {
    const r = await store("readonly", (s) => s.get(provider)) as Remembered | undefined;
    if (!r) return null;
    const refresh = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv as Uint8Array<ArrayBuffer> }, r.key, r.sealed));
    return refresh ? { account: r.account, name: r.name, refresh, home: r.home !== false, ...(r.gateClient ? { gateClient: r.gateClient } : {}) } : null;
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
  /** The provider connected on this page as /home ("" none); the cloud provider whose connection holds /home (or is being had for it). */
  #provider = "";
  #cloud = "";
  /** Each cloud provider's connection, by its word: /home's, and those for further folders only. */
  readonly #conns = new Map<string, Conn>();
  /** What each provider said it has still to save (only those with something). */
  readonly #savingBy = new Map<string, { pending: number; bytes: number; waiting: boolean; held?: string; kept?: boolean }>();
  /** Providers whose waiting changes have been said, once, to be kept in this browser alone. */
  readonly #keptTold = new Set<string>();
  /** Why saving to each provider is held, as last told in a box (told again only when it changes). */
  readonly #heldTold = new Map<string, string>();
  /** A keyed provider's settings, tested by CloudFS and handed here for the connect that follows. */
  readonly #keys = new Map<string, { settings: string; account: string; name: string }>();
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
    // (Not for changes kept in this browser's private storage, which a reload loses none of: ADR 0102.)
    window.addEventListener("beforeunload", (e) => { if ([...this.#savingBy.values()].some((x) => x.pending > 0 && !x.kept)) e.preventDefault(); });
    this.#connectors = {
      ...Object.fromEntries(Object.entries(CLOUDS).map(([id, cloud]): [string, Connector] => [id, {
        ready: () => cloud() !== null,
        resume: () => this.#resumeCloud(id, true),
        connect: () => this.#connectCloud(id),
        disconnect: () => this.#disconnectCloud(id),
      }])),
      ...Object.fromEntries([...KEYED].map((id): [string, Connector] => [id, {
        ready: () => true,
        resume: () => this.#resumeCloud(id, true),
        connect: () => this.#connectKeys(id, true),
        disconnect: () => this.#disconnectCloud(id),
      }])),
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
    for (const [id, c] of this.#conns) if (c.access) this.#sendToken(id, c.access);
    if (this.#provider === "folder" && this.#folder) this.#post({ op: "folder", handle: this.#folder.handle, name: this.#folder.name });
    this.#hello();
    this.#foldersText = null;
    void this.#sendFolders();
  }

  /** The provider connected on this page ("" none), and the bytes of files still to save to it. */
  get provider(): string { return this.#provider; }
  get unsavedBytes(): number { return this.#pending > 0 ? this.#left.bytes : 0; }
  /** How many changes wait to be sent, to every provider, as CloudFS last said (Log out's question on a suspended session's screen). */
  get waitingCount(): number { return this.#pending; }
  /** For a suspend's or a resume's card, while one is up: how many wait to be saved and their bytes; bytes fetched. */
  onSaving: ((pending: number, bytes: number) => void) | null = null;
  onFetched: ((bytes: number) => void) | null = null;
  /** A resume's card is up (or has gone): CloudFS tells the bytes it fetches meanwhile. */
  watchFetching(on: boolean): void { this.#post({ op: "fetching", on }); }

  /** The first screen is up: the base record is asked which provider this user's is (the gate's word; none without a gate). */
  shown(): void {
    void this.#base.refresh().then((base) => {
      if (!base) return;
      this.#suggested = base.home;
      gateGoogle = base.google;
      this.#hello();
      this.#offerHome();
    });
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
    if (KEYED.has(this.#suggested)) {
      // (Its key is typed, not given by a provider's page: Configure's Storage section asks for it.)
      this.#none("reconnect", this.#suggested, undefined, true);
      this.#ui.tell("Your home", `Your home is kept in ${name === "S3-compatible bucket" ? "an S3-compatible bucket" : name}, whose key this browser has not been given. In Configure's Storage section, choose it under Keep Home in, enter the bucket's settings and key, and press Connect.`);
      this.#ui.homeless?.(false);
      return;
    }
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
    // (Which providers keep refused changes in this browser: told first, before any tree starts.)
    this.#keepText = this.#ui.options().find(([n]) => n === KEEP_WAITING_OPTION)?.[1] ?? "";
    this.#post({ op: "keep-waiting", text: this.#keepText });
    this.#post({ op: "hello", suggested: this.#suggested, ready, guest: guest() });
  }
  #keepText = "";
  #post(m: ToCloudFs): void { this.#port?.postMessage(m); }
  /**
   * (`asking`: a question about it follows at once, or after a moment, as a host folder's to allow again. `folders`: said
   * of a connection for further folders only, which /home does not wait for.)
   */
  #none(why: "reconnect" | "offline" | "none" | "cancelled", provider = this.#cloud || "dropbox", name?: string, asking = false, folders = false): void {
    const c = this.#conns.get(provider);
    this.#post({ op: "no-token", why, account: c?.access?.account ?? c?.kept ?? "", endpoints: endpointsOf(provider), provider, ...(name ? { name } : {}), ...(folders ? { folders } : {}) });
    if (!asking && !folders) this.#ui.homeless?.(why === "none");
  }

  async #heard(m: FromCloudFs): Promise<void> {
    if (m.op === "connect") {
      if (guest()) return this.#none("cancelled", m.provider || "dropbox", undefined, false, m.folders);
      if (m.folders) {
        // (For further folders only: by what this browser remembers of it, or its own page; /home stays as it is.)
        if (m.remembered) return void (await this.#resumeCloud(m.provider, false) || this.#none("none", m.provider, undefined, false, true));
        if (KEYED.has(m.provider)) return this.#connectKeys(m.provider, false);
        return CLOUDS[m.provider]?.() ? this.#connectCloud(m.provider, false) : this.#none("cancelled", m.provider, undefined, false, true);
      }
      if (m.remembered) {
        // (A cloud provider remembered for folders only is passed over; one made with the gate's Google client is ready before the gate answers.)
        for (const [id, c] of Object.entries(this.#connectors)) if ((c.ready() || id in CLOUDS) && await c.resume()) { this.#remembered = true; return; }
        this.#remembered = false;
        this.#none("none");
        return this.#offerHome();
      }
      // (Connected already, for further folders: it now holds /home too, and is remembered so.)
      const held = this.#conns.get(m.provider);
      if (held?.access && !held.home && !this.#keys.has(m.provider)) {
        held.home = true;
        this.#cloud = m.provider;
        if (held.refresh) void this.#rememberConn(m.provider, held).catch(() => {});
        return this.#took(m.provider, held.access);
      }
      const c = this.#connectors[m.provider];
      return c?.ready() ? c.connect() : this.#none("cancelled", m.provider);
    }
    if (m.op === "token-please") return this.#renew(m.provider ?? "dropbox", m.stale);
    if (m.op === "keys") { this.#keys.set(m.provider, { settings: m.settings, account: m.account, name: m.name }); return; }
    if (m.op === "disconnect") {
      const id = m.provider || this.#provider;
      if (id === this.#provider) this.#provider = "";
      this.#savingBy.delete(id);
      return this.#connectors[id]?.disconnect();
    }
    if (m.op === "saving") {
      const from = m.provider ?? "dropbox";
      if (m.pending === 0) this.#savingBy.delete(from);
      else this.#savingBy.set(from, { pending: m.pending, bytes: m.bytes, waiting: m.waiting, ...(m.held ? { held: m.held } : {}), ...(m.kept ? { kept: true } : {}) });
      // (Held, the storage full or over its limit: said once in a box, and on the notice while it lasts.)
      const held = m.pending > 0 ? m.held ?? "" : "";
      // (Said once a hold, not again each time its next try moves later: "...; tried again in 2 min".)
      const heldKey = held.replace(/; tried again in \d+ min$/, "");
      if (held && this.#heldTold.get(from) !== heldKey) {
        // (A moment later, when CloudFS has said whether what waits is kept in this browser's storage.)
        setTimeout(() => {
          // (Gone by then only if nothing waits; a report between tries that names no hold does not unsay it.)
          const now = this.#savingBy.get(from);
          if (!now) return;
          if (now.kept) this.#keptTold.add(from);
          this.#ui.tell("Storage", now.kept
            ? `Your changes are not yet saved to ${nameOf(from)}: ${now.held ?? held}.\n\nThey are kept in this browser and sent by themselves when it takes them again (Configure's Storage section has Sync now). Until then they are only in this browser: another browser does not see them, and clearing this browser's data loses them.`
            : `Your changes are held in this page and not yet saved to ${nameOf(from)}: ${now.held ?? held}.\n\nThey are tried again later by themselves; keep this page open until "Saving" goes, or they are lost.`);
        }, 1000);
      } else if (m.kept && m.pending > 0 && !held && !this.#keptTold.has(from) && !this.#heldTold.has(from)) {
        // (A moment later too: if a hold is said by then, its box says this with the reason, and one is enough.)
        setTimeout(() => {
          const now = this.#savingBy.get(from);
          if (!now?.kept || now.held || this.#heldTold.has(from)) return;
          this.#ui.tell("Storage", `${nameOf(from)} cannot take your changes now. They are kept in this browser and sent by themselves when it can. Until then they are only in this browser: another browser does not see them, and clearing this browser's data loses them.`);
        }, 1000);
      }
      if (m.kept && m.pending > 0) this.#keptTold.add(from); else if (m.pending === 0) this.#keptTold.delete(from);
      // (Forgotten once nothing waits, not at a report between tries that names no hold, or the box came twice.)
      if (held) this.#heldTold.set(from, heldKey); else if (m.pending === 0) this.#heldTold.delete(from);
      // (Every provider's together: the notice says which.)
      const all = [...this.#savingBy.values()];
      m = { ...m, pending: all.reduce((n, x) => n + x.pending, 0), bytes: all.reduce((n, x) => n + x.bytes, 0), waiting: all.some((x) => x.waiting) };
      this.#pending = m.pending;
      // (What is added while saving goes on raises the total; all saved, the next notice counts from nothing.)
      if (m.pending === 0) this.#all = { items: 0, bytes: 0 };
      else {
        this.#all.items += Math.max(0, m.pending - this.#left.items);
        this.#all.bytes += Math.max(0, m.bytes - this.#left.bytes);
      }
      this.#left = { items: m.pending, bytes: m.bytes };
      this.#waiting = m.waiting;
      if (m.failed.length) this.#ui.tell("Storage", `These could not be saved to ${nameOf(from)}:\n\n${m.failed.join("\n")}`);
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
      const to = [...this.#savingBy.keys()].map(nameOf).join(" and ") || nameOf(this.#provider || this.#cloud || "dropbox");
      const held = [...this.#savingBy.values()].some((x) => x.held);
      const kept = [...this.#savingBy.values()].every((x) => x.kept) && (held || this.#waiting);
      // (Kept in this browser's storage, waiting for the provider: a state of its own, which holds nothing up.)
      const text = kept ? `${this.#pending} change${this.#pending === 1 ? "" : "s"} waiting for ${to}${held ? "'s limit" : ""}: kept in this browser, sent later`
        : `${this.#waiting || held ? "Waiting to save" : "Saving"} to ${to}…${held ? " (full or over its limit for today: kept here, tried again later)" : ""}${parts.length ? ` ${parts.join(" · ")}` : ""}`;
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

  // --- The cloud providers ------------------------------------------------------------------------------

  /**
   * Connected again by what this browser remembers of `id`, if anything: as /home (`home`; one remembered for further
   * folders only is not), or for further folders.
   */
  async #resumeCloud(id: string, home: boolean): Promise<boolean> {
    const kept = await remembered(id);
    if (!kept || (home && !kept.home)) return false;
    // (Made with the gate's Google client: that client again, before the gate has answered.)
    if (id === "gdrive" && kept.gateClient && !gateGoogle) gateGoogle = kept.gateClient;
    if (!CLOUDS[id]?.() && !KEYED.has(id)) return false;
    if (KEYED.has(id) && kept.account) useKeyed(kept.account);
    this.#conns.set(id, { access: null, refresh: kept.refresh, name: kept.name, kept: kept.account, renewing: null, home, ...(kept.gateClient ? { gateClient: kept.gateClient } : {}) });
    if (home) this.#cloud = id;
    await this.#renew(id);
    return true;
  }

  #rememberConn(id: string, c: Conn): Promise<void> {
    return remember(id, { account: c.kept, refresh: c.refresh ?? "", name: c.name, home: c.home, ...(c.gateClient ? { gateClient: c.gateClient } : {}) });
  }

  #sendToken(id: string, t: CloudTokens): void {
    const c = this.#conns.get(id);
    this.#post({ op: "token", token: t.access, account: t.account, name: c?.name ?? "", endpoints: endpointsOf(id), ...(id !== "dropbox" ? { provider: id } : {}), ...(c && !c.home ? { folders: true } : {}) });
  }

  /** A new access token for `id` from its refresh token, to CloudFS (or why there is none). */
  #renew(id: string, stale?: string): Promise<void> {
    const conn = this.#conns.get(id);
    if (!conn) { this.#none("reconnect", id, undefined, false, id !== this.#cloud); return Promise.resolve(); }
    if (conn.access && conn.access.access !== stale && conn.access.expires > Date.now() + 60_000) {
      this.#sendToken(id, conn.access);
      return Promise.resolve();
    }
    // (A keyed provider's token is its settings, which do not expire: handed over again as they are.)
    if (KEYED.has(id)) {
      if (!conn.refresh) { this.#none("reconnect", id, conn.name, false, !conn.home); return Promise.resolve(); }
      this.#took(id, { access: conn.refresh, expires: Infinity, account: conn.kept });
      return Promise.resolve();
    }
    return conn.renewing ??= (async () => {
      const c = CLOUDS[id]?.();
      // (Made with another Google client than the one now in use, the gate's having been replaced or set since: its
      // refresh token is that client's alone, so it connects again without asking Google in vain.)
      const otherClient = id === "gdrive" && (conn.gateClient ?? "") !== gateGoogle && !dev()?.gdrive?.clientId;
      if (!c || !conn.refresh || otherClient) return this.#none("reconnect", id, conn.name, false, !conn.home);
      try {
        const t = await c.oauth.refresh(fetch, c.endpoints, c.client, conn.refresh);
        t.account ||= conn.kept;
        // (A provider that gives a new refresh token with each renewal, as Microsoft's does: that one is remembered.)
        if (t.refresh && t.refresh !== conn.refresh) { conn.refresh = t.refresh; await this.#rememberConn(id, conn).catch(() => {}); }
        this.#took(id, t);
      } catch (e) {
        this.#none(e instanceof CloudError && e.kind === "auth" ? "reconnect" : "offline", id, conn.name, false, !conn.home);
      }
    })().finally(() => { conn.renewing = null; });
  }

  #took(id: string, t: CloudTokens): void {
    const conn = this.#conns.get(id);
    if (!conn) return;
    conn.access = t;
    conn.kept = t.account;
    this.#sendToken(id, t);
    if (conn.home) this.#connected(id);
  }

  /**
   * Connecting: the provider's own page, in a window of the browser's; its answer comes back by the callback page. For
   * /home (`home`), or for further folders only.
   */
  async #connectCloud(id: string, home = true): Promise<void> {
    const c = CLOUDS[id]?.();
    if (!c) return this.#none("cancelled", id, undefined, false, !home);
    const { verifier, challenge } = await pkce();
    const state = `ossys-storage-${crypto.randomUUID()}`;
    const redirect = new URL(CALLBACK, location.href).href;
    const url = c.oauth.authorizeUrl(c.endpoints, c.client, redirect, challenge, state);
    const channel = new BroadcastChannel(CHANNEL);
    let ended = false;
    const end = (why?: "cancelled") => { if (ended) return; ended = true; channel.close(); clearTimeout(timer); if (why) this.#none(why, id, undefined, false, !home); };
    const timer = setTimeout(() => end("cancelled"), CONNECT_MS);
    channel.onmessage = (e: MessageEvent<{ state?: string; query?: string }>) => {
      if (e.data?.state !== state) return;
      end();
      const q = new URLSearchParams(e.data.query ?? "");
      const code = q.get("code");
      if (!code) return this.#none("cancelled", id, undefined, false, !home);
      void (async () => {
        try {
          const t = await c.oauth.exchange(fetch, c.endpoints, c.client, code, verifier, redirect);
          const who = await c.oauth.whoIs(fetch, c.endpoints, t.access);
          t.account ||= who.account;
          // (Through the gate's token exchange: its client is remembered with the connection.)
          const gateClient = id === "gdrive" && c.endpoints.token === GATE_GDRIVE_TOKEN ? c.client.id : undefined;
          const conn: Conn = { access: null, refresh: t.refresh ?? null, name: who.name, kept: t.account, renewing: null, home: home || (this.#conns.get(id)?.home ?? false), ...(gateClient ? { gateClient } : {}) };
          this.#conns.set(id, conn);
          if (conn.home) this.#cloud = id;
          if (t.refresh) await this.#rememberConn(id, conn).catch(() => {});
          this.#took(id, t);
        } catch {
          this.#none("cancelled", id, undefined, false, !home);
        }
      })();
    };
    const go = () => { if (!window.open(url, "ossys-storage", "popup,width=640,height=760")) end("cancelled"); };
    // (At once within the user's click in Configure; otherwise the page asks first, and that button is the gesture.)
    if (activeNow()) go();
    else this.#ui.ask(`Connect ${nameOf(id)}`, home ? c.asks : `OSSys asks to connect your ${nameOf(id)}, for the folders of it you mount: its own page opens in a new window. /home stays where it is.`, "Connect...", go);
  }

  /**
   * Connecting a provider by keys: the settings CloudFS tested and handed over just before (`keys`), kept in this browser
   * as a refresh token is. For /home (`home`), or for further folders only.
   */
  async #connectKeys(id: string, home: boolean): Promise<void> {
    const k = this.#keys.get(id);
    if (!k) return this.#none("cancelled", id, undefined, false, !home);
    this.#keys.delete(id);
    let at = "", bucket = "";
    try { const s = JSON.parse(k.settings) as { endpoint?: string; bucket?: string; prefix?: string }; at = new URL(s.endpoint ?? "").origin; bucket = `${s.bucket ?? ""}${s.prefix ? `/${s.prefix}` : ""}`; } catch { /* refused below */ }
    // (Never this site's own address, or its sandbox's: a bucket's requests go only to a storage provider.)
    if (!at || at === location.origin || at === sandboxOrigin()) {
      this.#ui.tell("Storage", "Not connected: the bucket's endpoint is this site's own address, not a storage provider's.");
      return this.#none("cancelled", id, undefined, false, !home);
    }
    // A bucket this browser has not kept the user's files in: asked once, here, where no program can answer for the
    // user, before /home (or the bucket's folders) moves there.
    if (!usedKeyed().includes(k.account)) {
      const asked = home ? `Keep your home folder in the bucket ${bucket} at ${at}?` : `Keep your S3 folders in the bucket ${bucket} at ${at}?`;
      const why = " Every file saved there goes to that bucket, and what is in it is what your files are. Connect only a bucket you set up yourself in Configure's Storage section.";
      return this.#ui.ask("Storage", asked + why, "Connect", () => { useKeyed(k.account); void this.#keysTaken(id, home, k); }, "Cancel", () => this.#none("cancelled", id, undefined, false, !home));
    }
    return this.#keysTaken(id, home, k);
  }

  async #keysTaken(id: string, home: boolean, k: { settings: string; account: string; name: string }): Promise<void> {
    const conn: Conn = { access: null, refresh: k.settings, name: k.name, kept: k.account, renewing: null, home: home || (this.#conns.get(id)?.home ?? false) };
    this.#conns.set(id, conn);
    if (conn.home) this.#cloud = id;
    await this.#rememberConn(id, conn).catch(() => {});
    this.#took(id, { access: k.settings, expires: Infinity, account: k.account });
  }

  async #disconnectCloud(id: string): Promise<void> {
    const c = CLOUDS[id]?.(), conn = this.#conns.get(id);
    if (conn?.access && c) await c.oauth.revoke(fetch, c.endpoints, c.client, { ...conn.access, ...(conn.refresh ? { refresh: conn.refresh } : {}) });
    this.#conns.delete(id);
    if (this.#cloud === id) this.#cloud = "";
    await forget(id);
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
      // (One disconnected by the user needs nothing of the browser, so nothing is asked for it.)
      if (f.kind !== "folder" || f.off) { handed.push({ ...f, allowed: true }); continue; }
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
        if (f.kind !== "folder" || f.off) continue;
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
    const keep = options.find(([n]) => n === KEEP_WAITING_OPTION)?.[1] ?? "";
    if (keep !== this.#keepText) { this.#keepText = keep; this.#post({ op: "keep-waiting", text: keep }); }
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
