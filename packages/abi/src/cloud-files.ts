// What the page and CloudFS say to each other, over a MessagePort of their own that the kernel's
// worker makes when CloudFS's worker starts, as for HostFS (host-files.ts). CloudFS asks the page to connect
// (Configure's Storage section asked CloudFS); the page holds the user's tokens and folder handles:
// it hands CloudFS a short-lived access token when asked, renews it from the refresh token it keeps, and says
// when there is none to be had. CloudFS says how many changes are still to be saved, so the page can show
// "Saving…" and hold a reload or a shutdown until they are; and it saves at once when the page asks.
// Nothing here is on the call path: programs reach CloudFS through FileSwitch.
import type { CloudEndpoints } from "./cloud-provider.ts";

/** From the page to CloudFS. */
export type ToCloudFs =
  /**
   * At the start, and again when the gate has answered: the gate's word for this user ("" without a gate), the
   * providers this page can connect (`ready`: an app key is set for it, or the browser keeps folder handles), and
   * whether the user is a guest (no storage). CloudFS works out what to offer (`homeOffers`); the
   * first hello also has it connect again by what this browser remembers.
   */
  | { op: "hello"; suggested: string; ready: string[]; guest: boolean }
  /** A host folder for /home (the provider "folder"): its handle, allowed for reading and writing, and its name. */
  | { op: "folder"; handle: unknown; name: string }
  /**
   * An access token for the account `account` (`name`: who, as the provider says) of `provider` (Dropbox when not
   * said); the endpoints are the provider's own unless a test says otherwise. `folders`: the provider is connected for
   * further folders only (another, or nothing, holds /home).
   */
  | { op: "token"; token: string; account: string; name: string; endpoints: CloudEndpoints; provider?: string; folders?: boolean }
  /**
   * No token: the user must connect again (`reconnect`), Dropbox cannot be reached (`offline`), this browser remembers no
   * connection (`none`, for a connect with `remembered`), or the user did not allow it (`cancelled`). `account`: whose, if known.
   * `folders`: said of a connection for further folders only.
   */
  | { op: "no-token"; why: "reconnect" | "offline" | "none" | "cancelled"; account: string; endpoints: CloudEndpoints; provider?: string; name?: string; folders?: boolean }
  /** Save everything now (a reload or a shutdown is waiting): answered by `flushed`. */
  | { op: "flush"; id: number }
  /**
   * The further folders (FOLDERS_OPTION), the whole list, at the start and whenever it or a permission changes: each
   * host folder with its handle (none: this browser has no such folder) and whether the browser allows it now.
   */
  | { op: "folders"; list: HandedFolder[] }
  /** A resume's card is up (`on`) or has gone: while it is, CloudFS tells the bytes of whole files it fetches (`fetched`). */
  | { op: "fetching"; on: boolean }
  /** KEEP_WAITING_OPTION's text, at the start and whenever it changes: which providers keep refused changes in this browser. */
  | { op: "keep-waiting"; text: string };

/** A further folder as the page hands it to CloudFS. */
export interface HandedFolder extends StorageFolder { handle?: unknown; allowed: boolean }

/** From CloudFS to the page. */
export type FromCloudFs =
  /**
   * Connect `provider`: with `remembered`, only by what this browser remembers (no window; `provider` "" for whichever
   * it remembers for /home); else by the provider's own page, or for "folder" the browser's folder chooser (or, for a folder
   * remembered that the browser wants allowed again, its question). `folders`: a cloud provider for further folders
   * only, whatever holds /home (its tokens remembered apart, never taken for /home at the next start).
   */
  | { op: "connect"; provider: string; remembered: boolean; folders?: boolean }
  /** Disconnected: the page forgets the tokens (and tells the provider), or the folder handle. */
  | { op: "disconnect"; provider: string }
  /** A token is wanted for `provider` (Dropbox when not said): `stale`, if given, is one the provider refused, so a new one is needed. */
  | { op: "token-please"; stale?: string; provider?: string }
  /**
   * How many files and folders are still to be saved to `provider` (Dropbox when not said), and how many bytes of files;
   * `waiting`: nothing can be sent now (offline, or no token); `failed`, what could not be saved (path and why), since the last word.
   * `held`: why saving is held although the provider can be reached (the storage full, or over its limit for today): the
   * changes stay here and are tried again later. `kept`: every change waiting is kept in this browser's private storage
   * (ADR 0102: a provider refusing them for now, an S3-compatible bucket over its cap), so a reload or a closed tab loses
   * none of them and is not held for them.
   */
  | { op: "saving"; pending: number; bytes: number; waiting: boolean; failed: string[]; provider?: string; held?: string; kept?: boolean }
  /** Whether the provider is reachable: `offline` makes its files read-only (the copy kept here), `reconnect` refuses them. */
  | { op: "state"; state: "online" | "offline" | "reconnect"; provider?: string }
  /** The flush asked for is done, `left` changes not saved (offline, or no token). */
  | { op: "flushed"; id: number; left: number }
  /**
   * The settings of a provider connected by keys (`provider` "s3": its JSON, the secret key in it), as Configure handed
   * them (`use-keys`), tested: the page keeps them in this browser as a connection's refresh token, and a `connect`
   * follows.
   */
  | { op: "keys"; provider: string; settings: string; account: string; name: string }
  /** Bytes of whole files fetched from the provider since the page asked (`fetching`): at most ten times a second. */
  | { op: "fetched"; bytes: number };

/** CloudFS's end of the port, as its worker gives it (`ctx.host` has it as `cloud`). */
export interface CloudFilesPort {
  post(message: FromCloudFs): void;
  onMessage: ((message: ToCloudFs) => void) | null;
}

/** Where the page kept the stored options in the user's storage until 6 Dec 2026 (the Filer applies it once into $CHOICES). */
export const OLD_CHOICES_PATH = "/.config/ossys/choices.json";

/**
 * The kinds of storage (Configure ▸ Storage): one entry for each, saying how it is
 * chosen, connected and mounted. Each may hold /home (`home`) and be mounted as a further folder at a path of the user's
 * (`folders`: the list `storage.folders`, FOLDERS_OPTION). Adding a kind is adding an entry here, its way of connecting
 * on the page (`connectors` in packages/desktop/src/storage.ts), its filing system in CloudFS, and its line in
 * Configure's table (`KINDS` in !Configure/storage.py).
 */
export interface StorageKind {
  /** Its word: in `connect`, in the gate's `user_storage`, in the options system.home, system.home-offers and storage.folders. */
  id: string;
  /** As the user sees it, as where /home is kept. */
  name: string;
  /** As the user sees it, as a kind of folder. */
  folderName: string;
  /**
   * How it is connected: not at all (memory), by the provider's own page (OAuth: the page keeps the tokens), by a folder
   * the browser gives, by a program CloudFS starts that serves the folder through ServedFS (an SSH server's, by sshfs), or
   * by keys typed in Configure (an S3-compatible bucket: its settings and secret key handed to the page through CloudFS,
   * `use-keys`, and kept in this browser as a refresh token is).
   */
  connects: "none" | "oauth" | "keys" | "folder" | "program";
  /** The filing system mounted at /home while it is connected (the memory volume otherwise). */
  fs: string;
  /** What /home is while it holds it, as the log says it ("the Dropbox folder Apps/OSSys"). */
  where: string;
  /** What it needs besides an account (no guest has storage): this OSSys set up for it (an app key), or a browser that keeps folder handles (Chromium). */
  needs: "nothing" | "app-key" | "folder-handles";
  /** A cloud provider, offered only where the gate's word names it (or there is no gate). */
  cloud: boolean;
  /** Whether it may hold /home, and be mounted as a folder of its own. */
  home: boolean;
  folders: boolean;
  /**
   * How a folder of it is chosen: by its size (a memory volume of its own), by a folder within it (a cloud provider's,
   * whatever holds /home), by the browser's folder chooser (a host folder: its handle kept by the page), or by where it
   * is on a server (`[user@]host:port:dir`, parseSshSource).
   */
  source: "size" | "within" | "chooser" | "remote";
}

export const STORAGE_KINDS: readonly StorageKind[] = [
  { id: "memory", name: "Memory only", folderName: "Memory", connects: "none", fs: "ramfs", where: "the memory volume", needs: "nothing", cloud: false, home: true, folders: true, source: "size" },
  { id: "dropbox", name: "Dropbox", folderName: "Dropbox folder", connects: "oauth", fs: "cloudfs", where: "the Dropbox folder Apps/OSSys", needs: "app-key", cloud: true, home: true, folders: true, source: "within" },
  { id: "gdrive", name: "Google Drive", folderName: "Google Drive folder", connects: "oauth", fs: "cloudfs", where: "the folder OSSys in Google Drive", needs: "app-key", cloud: true, home: true, folders: true, source: "within" },
  { id: "onedrive", name: "OneDrive", folderName: "OneDrive folder", connects: "oauth", fs: "cloudfs", where: "the folder Apps/OSSys in OneDrive", needs: "app-key", cloud: true, home: true, folders: true, source: "within" },
  { id: "s3", name: "S3-compatible bucket", folderName: "S3 bucket folder", connects: "keys", fs: "cloudfs", where: "the S3-compatible bucket", needs: "nothing", cloud: true, home: true, folders: true, source: "within" },
  { id: "folder", name: "A host folder", folderName: "Host folder", connects: "folder", fs: "homefolder", where: "a host folder", needs: "folder-handles", cloud: false, home: true, folders: true, source: "chooser" },
  { id: "ssh", name: "SSH", folderName: "SSH folder", connects: "program", fs: "served", where: "a directory on an SSH server", needs: "nothing", cloud: false, home: false, folders: true, source: "remote" },
];

/**
 * An SSH folder's source in storage.folders: `[user@]host:port:dir` (the port empty for ssh's own choice, the host in
 * brackets if it is an IPv6 address; the directory as the server takes it, empty for the user's home there). Its parts,
 * or null if it is not one.
 */
export function parseSshSource(source: string): { target: string; port: string; dir: string } | null {
  const close = source.startsWith("[") || source.includes("@[") ? source.indexOf("]") : -1;
  const first = source.indexOf(":", close + 1);
  const second = first < 0 ? -1 : source.indexOf(":", first + 1);
  if (first <= 0 || second < 0) return null;
  const target = source.slice(0, first), port = source.slice(first + 1, second), dir = source.slice(second + 1);
  // (A user and a host, neither empty, nothing an ssh option or the command line could take otherwise.)
  const at = target.indexOf("@"), host = target.slice(at + 1);
  if (!host || at === 0 || target.startsWith("-") || host.includes("@") || /[\s"'\\]/.test(target)) return null;
  if (port && !/^\d{1,5}$/.test(port)) return null;
  return { target, port, dir };
}
/** Those that may hold /home. */
export const HOME_PROVIDERS: readonly StorageKind[] = STORAGE_KINDS.filter((k) => k.home);
/** Whether a kind is a cloud provider's (connected by OAuth, or by keys: its files in CloudFS's tree). */
export const isCloudKind = (id: string): boolean => STORAGE_KINDS.some((k) => k.id === id && (k.connects === "oauth" || k.connects === "keys"));
/** (The name it had while only /home was kept so.) */
export type HomeProvider = StorageKind;

/** What a page with these means can offer, in the table's order: memory always; nothing else to a guest. */
export function homeOffers(can: { guest: boolean; suggested: string; ready: readonly string[] }): string[] {
  return HOME_PROVIDERS.filter((p) => p.connects === "none"
    || (!can.guest && can.ready.includes(p.id) && (!p.cloud || can.suggested === "" || can.suggested === p.id))).map((p) => p.id);
}

/**
 * What a page with these means can offer as further folders' providers: the cloud providers this page can connect,
 * whatever the gate names for /home (none to a guest).
 */
export function folderOffers(can: { guest: boolean; ready: readonly string[] }): string[] {
  return can.guest ? [] : STORAGE_KINDS.filter((k) => k.cloud && k.folders && can.ready.includes(k.id)).map((k) => k.id);
}

/**
 * The read-only options CloudFS keeps up to date through the Wimp: how /home stands ("<provider> <state> <pending>"), and
 * what may be offered (words: those for /home, then `+<id>` for each cloud provider a further folder may be of).
 */
export const HOME_OPTION = "system.home", HOME_OFFERS_OPTION = "system.home-offers";

/**
 * The further folders: a stored option, one folder to a line,
 * `<path>\t<kind>\t<source>\t<rw|ro>\t<name>`, and `\toff` after it while the user has it disconnected (it stays in the list, and
 * is not mounted until it is connected again). The source is a memory volume's size ("256m"), a cloud provider's folder's path
 * within that provider's folder (its app folder, or the folder OSSys: "/Photos"), a host folder's number, by which the page keeps its handle in this browser
 * (`name` is then the folder's own name), or an SSH folder's server and directory (`[user@]host:port:dir`, parseSshSource: CloudFS
 * starts sshfs for it, which ServedFS mounts; `connect` then says why it could not connect, and connect-folders("ssh") tries again). Configure ▸ Storage changes it; the page reads it and hands CloudFS the list,
 * with the handles; CloudFS mounts them and says how each stands in FOLDERS_STATE_OPTION, one to a line,
 * `<path>\t<state>\t<why>`: `mounted`, `allow` (the browser wants the host folder allowed again), `missing` (this
 * browser has no such host folder: it was added in another), `connecting` (its provider is being connected), `connect`
 * (its provider is not connected in this browser, or wants connecting again: Connect in Configure), `reconnecting` (an
 * SSH folder whose connection ended, connected again by itself after a while; `why` the last reason; Connect tries at
 * once), `disconnected` (by the user), `refused` (`why`).
 */
export const FOLDERS_OPTION = "storage.folders", FOLDERS_STATE_OPTION = "system.folders";

/**
 * Which cloud providers keep the changes they refuse for now in this browser, to send later (ADR 0102): Configure ▸
 * Storage's "Keep changes in this browser when the storage cannot take them", a stored option (so in Boot.json, with
 * the rest of storage.*), words "+dropbox" or "-s3". Unsaid, an S3-compatible bucket keeps them and the others do not.
 */
export const KEEP_WAITING_OPTION = "storage.keep-waiting";
export const KEEPS_WAITING_FIRST: ReadonlySet<string> = new Set(["s3"]);
/** Whether `provider` keeps refused changes in this browser, by KEEP_WAITING_OPTION's text. */
export function keepsWaiting(text: string, provider: string): boolean {
  const words = text.split(/\s+/);
  return words.includes(`+${provider}`) ? true : words.includes(`-${provider}`) ? false : KEEPS_WAITING_FIRST.has(provider);
}

export interface StorageFolder { path: string; kind: string; source: string; writable: boolean; name: string; /** Disconnected by the user: listed, not mounted. */ off?: boolean }

export function parseFolders(text: string): StorageFolder[] {
  const out: StorageFolder[] = [];
  for (const line of text.split("\n")) {
    const [path = "", kind = "", source = "", rw = "rw", name = "", off = ""] = line.split("\t");
    if (!path || !STORAGE_KINDS.some((k) => k.id === kind && k.folders)) continue;
    out.push({ path, kind, source, writable: rw !== "ro", name, ...(off === "off" ? { off: true } : {}) });
  }
  return out;
}
export function formatFolders(list: readonly StorageFolder[]): string {
  return list.map((f) => [f.path, f.kind, f.source, f.writable ? "rw" : "ro", f.name, ...(f.off ? ["off"] : [])].join("\t")).join("\n");
}

/** Top-level names that are the system's: no folder is mounted at or under them (nor at / or /home itself). */
export const SYSTEM_TOPS: readonly string[] = ["apps", "bin", "boot", "dev", "etc", "host", "lib", "lib64", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var"];

/** Why a folder may not be mounted at `path` as written ("" if it may): an absolute path, of plain names, not the system's. */
export function folderPathProblem(path: string): string {
  if (!path.startsWith("/")) return "a folder's path begins with /";
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return "/ is the system's";
  if (parts.some((p) => p === "." || p === ".." || p.includes("\0") || p.includes("\t") || p.includes("\n"))) return "a path of plain names, please";
  if (path !== `/${parts.join("/")}`) return `write it as /${parts.join("/")}`;
  if (SYSTEM_TOPS.includes(parts[0]!)) return `/${parts[0]} is the system's`;
  if (parts[0] === "home" && parts.length === 1) return "/home itself is chosen above, as Home";
  if (parts[0] === "home" && parts[1] === ".unsaved") return "/home/.unsaved is the system's";
  return "";
}
