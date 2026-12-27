// CloudFS: the user's own storage as /home: the app folder Apps/OSSys of the user's Dropbox, a folder of their Google
// Drive or of their OneDrive. Each provider is a CloudProvider of its own (packages/abi/src/dropbox.ts, gdrive.ts,
// onedrive.ts, made by PROVIDERS below); what follows says it of Dropbox, and the others do the same where their APIs
// can, as each one's file says (neither has a longpoll a browser can use: a look before use, and one every POLL_MS).
// An S3-compatible bucket (packages/abi/src/s3.ts, imported only when one is wanted) has no list of changes at all: the
// whole folder is listed once, at the first connection, and afterwards a directory is listed (`listDir`) when it is
// used and its last look is older than the provider's `freshMs`, never on a timer.
//
// Dropbox is where the files are. What is here is a view of it, brought up to date before it is used:
//   - The tree of names (with each file's revision and content hash) is listed from Dropbox at the first use,
//     and afterwards brought up to date with Dropbox's list of changes since the last look (its cursor)
//     whenever it is used and the last look is more than FRESH_MS old, unless a longpoll (below) is out at
//     Dropbox, which answers as soon as anything changes: then the listing stands until it answers.
//   - A file's bytes are fetched when it is first read, and held in memory (to HELD_MOST for the session).
//     Files of up to WHOLE_MOST are also kept in the browser's private storage (OPFS) by content hash, as a
//     cache for speed: a kept copy is used only when the listing names that very hash, so it is never stale.
//     Larger files are read in pieces, as asked for, and never kept.
//   - Writes are made here and saved behind: a file is sent to Dropbox when its last writer closes it (QUIET_MS
//     later, so that a file renamed into place at once goes up once, under its final name), several at a time.
//     Each upload is conditional on the revision the change was made from; if the file changed elsewhere in the
//     meantime, what was written here is saved beside it as "name (conflict <date>).ext" and both are shown.
//     The page shows "Saving…" while anything waits, holds a reload or a shutdown until it is saved (`flush`),
//     and warns before the tab closes. Renaming and moving go to Dropbox at once (a lock file never saved is
//     renamed here alone). Deleting is done here at once and in Dropbox behind, as saving is: a folder removed
//     with all it held goes as one delete, loose files together in batches, and a file only if Dropbox still has
//     the revision removed here (one changed elsewhere meanwhile stays, and is shown again).
//   - While connected and online, a request waits at Dropbox for any change (`list_folder/longpoll`); when one
//     comes the changes are fetched at once and told to the watches, so open viewers show what changed elsewhere
//     without waiting for their next use. `fsync` on a file waits for its save (fs 0.5.0's `sync`).
//   - Offline (Dropbox cannot be reached), /home is the copy kept in this browser, read-only: the names as last
//     listed, and the contents that were kept. Writes are refused (`rofs`) until Dropbox answers again.
//   - Without a usable token (the user must connect again), everything is refused (`access`) and the page shows
//     its Reconnect bar.
//
// Dropbox's names are not case sensitive (a name is found in any case, and kept as first written); it keeps no
// modes, links or owners: modes are kept here for the session (files 644, directories 755), links are refused.
// The page holds the tokens and hands this module an access token when asked (packages/abi/src/cloud-files.ts);
// no token reaches a program.
import {
  CloudError, Dropbox, DROPBOX_BATCH, KEEPS_WAITING_FIRST, keepsWaiting, DROPBOX_PIECE, err, GoogleDrive, isCloudKind, OneDrive, parseSshSource, STORAGE_KINDS, folderPathProblem, FOLDERS_STATE_OPTION, FsChangeKinds as K, FsOpenFlags as F, HOME_OFFERS_OPTION, HOME_OPTION, HOME_PROVIDERS, folderOffers, homeOffers, ok,
  type Caller, type CloudEndpoints, type CloudEntry, type CloudFilesPort, type CloudProvider, type CloudSpace, type DesktopWimp, type DropboxEndpoints, type Fetch, type FromCloudFs, type FsDescriptorImpl,
  type FsDescriptor, type FsDirEntry, type FsErrno, type FsFsStat, type FsStat, type HandedFolder, type KernelChild, type KernelProcess, type Result, type SystemEnv, type ToCloudFs,
} from "@ossys/abi";
import type { HostServices, ModuleDefinition } from "@ossys/kernel";
import { HostDir, HostTree } from "./hostfs.ts";
import { launch } from "./launch.ts";
import { MemDescriptor, MemFs, parseSize } from "./memfs.ts";
import { ChangeQueue, NotAFile } from "./watches.ts";

/** CloudFS's device number (the image is 2, DevFS 3, OPFS 4, ProcFS 5, HostFS 6, MemFS volumes 16 and up). */
const DEV = 7n;
/** A listing older than this is brought up to date before it is used. */
export const FRESH_MS = 2000;
/** A file closed after writing is saved this long after its last change. */
export const QUIET_MS = 300;
/** Uploads at once. */
const PARALLEL = 4;
/**
 * Small files ready together go as a batch: each its own upload session, closed with its data (BATCH_SESSIONS at once,
 * which takes no lock at Dropbox), then one commit of them all; at most DROPBOX_BATCH files and BATCH_BYTES a batch.
 */
const BATCH_SESSIONS = 8;
const BATCH_BYTES = 64 * 1024 * 1024;
/** A folder left empty is made by itself only once nothing has been put in it for this long (a file saved in it makes it). */
const FOLDER_QUIET_MS = 2000;
/** Deletes go this long after the last removal (so that a whole tree removed goes as one delete of its folder). */
export const DELETE_QUIET_MS = 1000;
/** Files up to this size are read whole (and kept by hash); larger ones are read in pieces of RANGE. */
const WHOLE_MOST = 64 * 1024 * 1024;
const RANGE = 4 * 1024 * 1024;
/** Clean contents held in memory, at most (the least recently used, of files nobody has open, are let go). */
const HELD_MOST = 256 * 1024 * 1024;
/**
 * Reading ahead, for a program reading through a directory's files (grep -r, a build): only files up to AHEAD_SIZE_MOST,
 * at most AHEAD_FILES and AHEAD_BYTES fetched and not yet read, AHEAD_PARALLEL downloads at once; after a refusal or
 * Dropbox asking to wait, none for AHEAD_PAUSE_MS.
 */
const AHEAD_SIZE_MOST = 1024 * 1024;
const AHEAD_FILES = 16;
const AHEAD_BYTES = 8 * 1024 * 1024;
const AHEAD_PARALLEL = 4;
const AHEAD_PAUSE_MS = 30_000;
/** The least size of a file Dropbox is asked to copy itself: smaller ones go as quickly through the caller, read ahead and saved in a batch. */
const COPY_SIZE_LEAST = AHEAD_SIZE_MOST;
/** Offline, Dropbox is asked again no more often than this. */
const OFFLINE_RETRY_MS = 10_000;
/** How long a request for changes waits at Dropbox (it adds up to 90 s of its own). */
const LONGPOLL_S = 120;
/** While saving, a change the longpoll tells of is fetched this long after (most are the saves themselves). */
const ECHO_MS = 1000;
/** The bytes still to send are counted again no sooner than this after the last count. */
const BYTES_MS = 250;
/**
 * A request for changes out at Dropbox for less than this (its own time, the 90 s Dropbox may add, and a margin) stands
 * for the listing being up to date: Dropbox answers it as soon as anything changes after its cursor.
 */
const LONGPOLL_LIVE_MS = (LONGPOLL_S + 90 + 30) * 1000;
/** After a request for changes fails other than by being offline, none is made for this long. */
const LONGPOLL_RETRY_MS = 60_000;
/** The listing is kept in the browser this long after the last change to it. */
const SAVE_TREE_MS = 2000;
/** The changes waiting are written to the browser's private storage this long after the last (while kept there). */
const KEEP_MS = 200;
/**
 * The providers whose refused changes wait in the browser's private storage (ADR 0102) unless Configure says otherwise
 * (KEEP_WAITING_OPTION): an S3-compatible bucket. The others keep them in the page alone, as before, unless chosen.
 */
const KEEPS_WAITING = KEEPS_WAITING_FIRST;
/** Dropbox's figures for the space are asked for again (behind) when older than this. */
export const SPACE_FRESH_MS = 60_000;
/** The first statfs waits this long at most for them (then says unknown; they are kept when they come). */
const SPACE_WAIT_MS = 5000;
/** A provider with no longpoll is asked for its changes this often while online (watches told of what changed elsewhere). */
export const POLL_MS = 30_000;

/**
 * Each provider's API, by its word (STORAGE_KINDS): adding one is a line here and its own file in packages/abi/src. An
 * S3-compatible bucket's is imported when one is first wanted, so a /home kept anywhere else fetches none of it; its
 * "token" is its settings (the secret key among them), which the page keeps as another provider's refresh token.
 */
type MakeProvider = (fetch: Fetch, endpoints: CloudEndpoints, token: (stale?: string) => Promise<string>, sleep?: (ms: number) => Promise<void>, log?: (m: string, level?: number) => void, now?: () => number) => CloudProvider | Promise<CloudProvider>;
const PROVIDERS: Record<string, MakeProvider> = {
  dropbox: (fetch, e, token, sleep) => new Dropbox(fetch, e as DropboxEndpoints, token, sleep),
  gdrive: (fetch, e, token, sleep) => new GoogleDrive(fetch, e, token, sleep),
  onedrive: (fetch, e, token, sleep) => new OneDrive(fetch, e, token, sleep),
  s3: async (fetch, _e, token, sleep, log, now) => {
    const b = new (await s3Code()).S3Bucket(fetch, token, sleep, now);
    b.onNote = (note) => log?.(note, 4);
    return b;
  },
};
/** The S3 provider's code, fetched once, when first wanted. */
let s3Loading: Promise<typeof import("@ossys/abi/s3")> | null = null;
const s3Code = () => (s3Loading ??= import("@ossys/abi/s3"));

type State = "online" | "offline" | "reconnect";

/** `ctimeMs`: when its details last changed here, in this session (Dropbox, Google Drive, OneDrive and SFTP keep no change time): none is its `mtimeMs`. */
interface Common { name: string; parent: DirNode | null; ino: bigint; mtimeMs: number; ctimeMs?: number; mode: number; watches?: CloudWatch[]; gone?: boolean }
/**
 * A file. `rev`, `hash`, `rsize` and `rmtime` are Dropbox's copy as last seen (rev null: none, or none known at this
 * name); `size`, `mtimeMs` and `data` are what is here. `dirty`: changed here and not yet saved.
 */
interface FileNode extends Common {
  kind: "regular"; size: number; data: Uint8Array | null; dirty: boolean; version: number; changedAt: number;
  rev: string | null; hash: string | null; rsize: number; rmtime: number;
  /** The last `version` saved (-1: never, for a file made here); `lost`: a save Dropbox refused, for the next fsync to report. */
  saved: number; lost?: boolean;
  writers: number; opens: number; uploading: Promise<void> | null; loading: Promise<FsErrno | null> | null;
}
/** An upload under way: the file, the version, path, bytes and revision sent, its time; `end` ends it (once). */
interface Sending { f: FileNode; version: number; path: string; data: Uint8Array; base: string | null; modified: number; sent: number; end: () => void }
/** A directory; `remote`: Dropbox has it (one made here is made there when it is saved, or by a file saved in it). `making`: being made there. */
interface DirNode extends Common { kind: "directory"; children: Map<string, Node>; remote: boolean; making?: Promise<void> | null }
type Node = FileNode | DirNode;

const key = (name: string) => name.toLowerCase();
const nsOf = (ms: number) => BigInt(Math.round(ms)) * 1_000_000n;

/**
 * What the browser keeps for an account between visits: the listing as Dropbox last gave it (and its cursor), what was
 * removed here and is still to be deleted there, and contents by hash.
 */
export interface SavedTree {
  cursor: string;
  /** What the provider keeps of its own (its ids, for one that names files by id). */
  ids?: unknown;
  entries: [path: string, tag: "file" | "folder", rev?: string, hash?: string, size?: number, modified?: number][];
  deletes?: [path: string, tag: "file" | "folder", rev?: string][];
}

/**
 * A delete waiting to go to Dropbox: something removed here, as Dropbox had it (`rev`: a file's revision then, sent as
 * the condition, so a newer one made elsewhere is not deleted). `sending`: on its way.
 */
interface Del { path: string; tag: "file" | "folder"; rev: string | null; sending: boolean }

/**
 * The changes waiting for a provider that refuses them for now, as kept in the browser (ADR 0102): each file's path,
 * the revision its change was made from (null: new), its time, mode, the name its bytes are kept under and its size;
 * the folders made here and not yet there; the deletes (renames are kept as a delete of the old name and a file, or
 * files, at the new: never a move). Taken back at the next start and sent as the tree sends its changes: deletes
 * before what is made at their names, each file on the condition of its revision, so one changed elsewhere meanwhile
 * is kept beside as a conflict, never overwritten. An entry goes from here only once the provider has taken it.
 */
export interface Waiting {
  at: number;
  why: string;
  files: [path: string, base: string | null, modified: number, mode: number, name: string, size: number][];
  folders: string[];
  deletes: [path: string, tag: "file" | "folder", rev: string | null][];
}
export interface CloudCache {
  loadTree(account: string): Promise<SavedTree | null>;
  saveTree(account: string, tree: SavedTree): Promise<void>;
  get(account: string, hash: string): Promise<Uint8Array | null>;
  put(account: string, hash: string, data: Uint8Array): Promise<void>;
  /** Forgets every kept content but these. */
  keep(account: string, hashes: Set<string>): Promise<void>;
  /**
   * Forgets everything kept for the account: its contents, listing and cursor (Disconnect). Never the changes waiting
   * (`waiting/`), which go only once the provider has taken them (ADR 0102): those stay for the next connection.
   */
  forget(account: string): Promise<void>;
  /** The changes waiting (ADR 0102), if any were kept; a file's bytes by the name the list gives. */
  loadWaiting?(account: string): Promise<Waiting | null>;
  getWaiting?(account: string, name: string): Promise<Uint8Array | null>;
  /** Keeps a file's bytes: throws if the browser's storage will not take them (full). */
  putWaiting?(account: string, name: string, data: Uint8Array): Promise<void>;
  /** Keeps the list (null: nothing waits), and forgets every file's bytes it does not name. Throws as putWaiting does. */
  saveWaiting?(account: string, w: Waiting | null): Promise<void>;
}

/** The cache in the browser's private storage (OPFS), as `ossys-cloud/<account>/`; none where there is no OPFS. */
export async function opfsCache(): Promise<CloudCache | null> {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } } }).navigator?.storage;
  if (!storage?.getDirectory) return null;
  let top: FileSystemDirectoryHandle;
  try { top = await (await storage.getDirectory()).getDirectoryHandle("ossys-cloud", { create: true }); } catch { return null; }
  // (A bucket's account names a host, a bucket and a folder in it, which may hold "_" and "/" alike: written so that two
  // never share a directory, "_" itself escaped. The other providers' names are as they always were.)
  const named = (account: string) => account.startsWith("s3:") ? `s3_${[...new TextEncoder().encode(account.slice(3))].map((b) => /[A-Za-z0-9.-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, "0")}`).join("")}`
    : account.replace(/[^\w.-]/g, "_") || "_";
  const dir = async (account: string, blobs = false) => {
    const a = await top.getDirectoryHandle(named(account), { create: true });
    return blobs ? a.getDirectoryHandle("blobs", { create: true }) : a;
  };
  const write = async (d: FileSystemDirectoryHandle, name: string, data: Uint8Array | string) => {
    const w = await (await d.getFileHandle(name, { create: true })).createWritable();
    await w.write(data as Uint8Array<ArrayBuffer> | string);
    await w.close();
  };
  const read = async (d: FileSystemDirectoryHandle, name: string) => new Uint8Array(await (await (await d.getFileHandle(name)).getFile()).arrayBuffer());
  return {
    async loadTree(account) { try { return JSON.parse(new TextDecoder().decode(await read(await dir(account), "tree.json"))) as SavedTree; } catch { return null; } },
    async saveTree(account, tree) { await write(await dir(account), "tree.json", JSON.stringify(tree)).catch(() => {}); },
    async get(account, hash) { try { return await read(await dir(account, true), hash); } catch { return null; } },
    async put(account, hash, data) { await write(await dir(account, true), hash, data).catch(() => {}); },
    async keep(account, hashes) {
      try {
        const d = await dir(account, true);
        const gone: string[] = [];
        for await (const name of (d as unknown as { keys(): AsyncIterable<string> }).keys()) if (!hashes.has(name)) gone.push(name);
        for (const name of gone) await d.removeEntry(name).catch(() => {});
      } catch { /* nothing kept */ }
    },
    async forget(account) {
      // (All but what waits: the changes kept here are not lost by a Disconnect.)
      try {
        const a = await top.getDirectoryHandle(named(account));
        const gone: string[] = [];
        for await (const name of (a as unknown as { keys(): AsyncIterable<string> }).keys()) if (name !== "waiting") gone.push(name);
        for (const name of gone) await a.removeEntry(name, { recursive: true }).catch(() => {});
      } catch { /* nothing kept */ }
    },
    // (The changes waiting: `waiting/list.json` and each file's bytes beside it. Written without catching: full is said.)
    async loadWaiting(account) {
      try { return JSON.parse(new TextDecoder().decode(await read(await (await dir(account)).getDirectoryHandle("waiting"), "list.json"))) as Waiting; } catch { return null; }
    },
    async getWaiting(account, name) {
      try { return await read(await (await dir(account)).getDirectoryHandle("waiting"), name); } catch { return null; }
    },
    async putWaiting(account, name, data) { await write(await (await dir(account)).getDirectoryHandle("waiting", { create: true }), name, data); },
    async saveWaiting(account, w) {
      const a = await dir(account);
      if (!w) { await a.removeEntry("waiting", { recursive: true }).catch(() => {}); return; }
      const d = await a.getDirectoryHandle("waiting", { create: true });
      await write(d, "list.json", JSON.stringify(w));
      const names = new Set(w.files.map((f) => f[4]));
      const gone: string[] = [];
      for await (const name of (d as unknown as { keys(): AsyncIterable<string> }).keys()) if (name !== "list.json" && !names.has(name)) gone.push(name);
      for (const name of gone) await d.removeEntry(name).catch(() => {});
    },
  };
}

/** What the tree needs from around it: the network, the page (tokens), the cache, the log. */
export interface CloudOptions {
  fetch: Fetch;
  post(message: FromCloudFs): void;
  cache: CloudCache | null;
  log(message: string, level?: number): void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How often a provider with no longpoll is asked for its changes (POLL_MS unless a test says). */
  pollMs?: number;
  /** The provider's word, where it is known from the start (a tree for further folders only); else the page's first token says. */
  provider?: string;
  /** Whether a provider keeps the changes it refuses for now in this browser (KEEP_WAITING_OPTION; unsaid, KEEPS_WAITING). */
  keeps?: (provider: string) => boolean;
  /** Its device number (DEV, /home's, unless another tree is mounted beside it) and what it is in the log's words ("/home"). */
  dev?: bigint;
  what?: string;
}

/** Dropbox's error as an errno, for a call made for a program. */
function errnoOf(e: unknown): FsErrno {
  if (!(e instanceof CloudError)) return "io";
  if (e.kind === "auth") return "access";
  if (e.kind === "offline") return "io";
  if (e.kind === "busy") return "again";
  const s = e.summary;
  return /not_found/.test(s) ? "noent" : /conflict/.test(s) ? "exist" : /insufficient_space/.test(s) ? "nospc"
    : /disallowed_name|malformed_path|too_long/.test(s) ? "inval" : /no_write_permission|cant_/.test(s) ? "perm" : "io";
}
/**
 * A provider's refusal of a save as a provider that keeps what waits takes it (ADR 0102): full (Dropbox's
 * path/insufficient_space, Drive's storageQuotaExceeded, OneDrive's 507 quotaLimitReached: each provider says it so) is
 * held as a cap is; a server's error still there after the provider's own tries (5xx but 501 and 507) is busy; the rest
 * as it was (a permission, a name, a conflict). Rate limits (429, 503, Drive's 403 rateLimitExceeded) are busy already.
 */
export function curable(e: CloudError, who: string): CloudError {
  if (/insufficient_space/.test(e.summary)) return new CloudError("busy", `over_limit: ${who} is full (${e.summary})`, e.status, who);
  if (e.status >= 500 && e.status !== 501 && e.status !== 507) return new CloudError("busy", e.summary, e.status, who);
  return e;
}
const conflicted = (e: unknown) => e instanceof CloudError && e.kind === "call" && /^path\/conflict/.test(e.summary);
const missing = (e: unknown) => e instanceof CloudError && e.kind === "call" && /not_found/.test(e.summary);

/** "a/b.txt" saved beside itself as "a/b (conflict 2026-12-02).txt". */
export function conflictName(path: string, now: number): string {
  const slash = path.lastIndexOf("/"), name = path.slice(slash + 1), dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  return `${path.slice(0, slash + 1)}${stem} (conflict ${new Date(now).toISOString().slice(0, 10)})${ext}`;
}

/** A watch on one node, as MemFS's: it ends when its last handle goes, or when the node goes. */
class CloudWatch extends NotAFile implements FsDescriptorImpl {
  readonly queue = new ChangeQueue();
  #node: Node | null;
  readonly kinds: number;
  constructor(node: Node, kinds: number) {
    super();
    this.#node = node;
    this.kinds = kinds | K.ignored;
    (node.watches ??= []).push(this);
  }
  #detach(): void {
    const n = this.#node;
    if (!n?.watches) return;
    this.#node = null;
    n.watches.splice(n.watches.indexOf(this), 1);
    if (n.watches.length === 0) delete n.watches;
  }
  ended(): void {
    this.queue.push({ watch: 0, kinds: K.ignored, cookie: 0, name: "", isDir: false });
    this.queue.end();
    queueMicrotask(() => this.#detach());
  }
  takeChanges(room: number, wait: boolean, caller: Caller) { return this.queue.take(room, wait, caller); }
  poll(want: number, timeoutMs: number, caller: Caller) { return this.queue.poll(want, timeoutMs, caller); }
  waitReadable() { return ok(true); }
  drop(): void { this.#detach(); this.queue.end(); }
}

function tell(node: Node, kinds: number, name = "", isDir = false, cookie = 0): void {
  if (!node.watches) return;
  for (const w of node.watches) if (w.kinds & kinds) w.queue.push({ watch: 0, kinds: kinds | 0, cookie, name, isDir: isDir || (name === "" && node.kind === "directory") });
}
/** A change to `node`, told to its watches and its directory's. */
function told(node: Node, kinds: number): void {
  tell(node, kinds);
  if (node.parent) tell(node.parent, kinds, node.name, node.kind === "directory");
}
function gone(node: Node): void {
  node.gone = true;
  tell(node, K.deleteSelf);
  for (const w of node.watches ?? []) w.ended();
  if (node.kind === "directory") for (const c of node.children.values()) gone(c);
}

/** The tree: the engine every directory and file of CloudFS is a view of. */
export class CloudTree {
  readonly #o: CloudOptions;
  readonly #now: () => number;
  #ino = 1n;
  readonly root: DirNode;
  state: State = "online";
  #api: CloudProvider | null = null;
  /** The provider's word (Dropbox unless the page says otherwise), and its name in messages. */
  #kind = "dropbox";
  #who = "Dropbox";
  #account = "";
  #endpoints: CloudEndpoints | null = null;
  #token: string | null = null;
  #asking: { promise: Promise<string>; resolve(t: string): void; reject(e: unknown): void } | null = null;
  #starting: Promise<FsErrno | null> | null = null;
  #cursor: string | null = null;
  #synced = 0;
  /** Looks that brought the listing up to date (a provider polled for its changes is not asked again soon after one). */
  #looks = 0;
  /** Sync now: the whole listing is asked for again (a provider with no list of changes), the cursor kept until it has come. */
  #relist = false;
  #tried = 0;
  #syncing: Promise<void> | null = null;
  #mutating = 0;
  readonly #drained: (() => void)[] = [];
  readonly #queue = new Set<Node>();
  #inflight = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #urgent = false;
  readonly #flushes: ((left: number) => void)[] = [];
  /** What was removed here and waits to be deleted in Dropbox, by `key` of its path; the send under way; when the last was removed. */
  readonly #deletes = new Map<string, Del>();
  /** Copies Dropbox is making: the folder each goes in, and when it is done. */
  readonly #copies = new Set<{ dir: DirNode; done: Promise<void> }>();
  /** When the last copy Dropbox made was answered. */
  #copiedAt = -Infinity;
  #deleting: Promise<void> | null = null;
  #deletedAt = 0;
  /** Dropbox asked for a pause (too many writes): no delete goes before this. */
  #deleteRetryAt = 0;
  /** A batch of uploads is on its way (nothing else is started meanwhile). */
  #batching = false;
  /** Batches are not made before this (after one refused as a whole). */
  #batchOff = -Infinity;
  /** While a page of changes is taken in (with deletes waiting): each path's last entry in it. */
  #pageLast: Map<string, CloudEntry> | null = null;
  /** Deletes wanted now (a rename waits for them), and who waits. */
  #deletesNow = false;
  readonly #afterDeletes: (() => void)[] = [];
  /** What could not be saved, since it was last taken (the Storage icon shows it). */
  #failed: string[] = [];
  #reported = "";
  /** The uploads on their way, and the bytes still to send as last counted (and when: counted at most every BYTES_MS). */
  readonly #sending = new Set<Sending>();
  #bytes = 0;
  #bytesAt = -Infinity;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #held = new Map<FileNode, number>();
  #heldBytes = 0;
  /** Dropbox's figures for the space, as last asked for (null: never answered), and the question under way. */
  #space: (CloudSpace & { at: number }) | null = null;
  #spacing: Promise<void> | null = null;
  #spaceTried = -Infinity;
  #cookie = 0;
  /** The request waiting at Dropbox for changes, if one is. */
  #poll: AbortController | null = null;
  #pollFailed = -Infinity;
  /** When the request for changes now out at Dropbox was made (-Infinity: none is out: answered, backing off, stopped). */
  #pollOut = -Infinity;
  /** Disconnected: nothing more is fetched or kept. */
  #closed = false;
  /**
   * Reading ahead: the directory being read through (its files in order, and where each is), the last file read, and how
   * many of its next files to have fetched (0: none; doubled by each read that follows the pattern, halved going into
   * another directory, back to 0 when the pattern stops); those fetched ahead and not yet read, and their bytes.
   */
  #scan: { dir: DirNode; files: FileNode[]; at: Map<FileNode, number>; last: FileNode; window: number } | null = null;
  readonly #ahead = new Map<FileNode, number>();
  #aheadBytes = 0;
  #aheadLoading = 0;
  #aheadPausedUntil = -Infinity;

  /**
   * Changes refused for now kept in the browser's private storage (ADR 0102; KEEPS_WAITING's providers): on from the
   * first such refusal until nothing waits. The write under way and one asked for meanwhile; whether everything waiting
   * is kept as it is now (`#keptAll`, after a write with no change since), whether the storage refused the last write;
   * each file's bytes as kept (by name: this tree's tag, its inode and version), and a count of changes asked to be kept.
   */
  #keeping = false;
  #keepTimer: ReturnType<typeof setTimeout> | null = null;
  #keepWriting: Promise<void> | null = null;
  #keptAll = false;
  #keepFailed = false;
  readonly #keptNames = new Map<FileNode, string>();
  #keepAsked = 0;
  #keptText = "";
  readonly #keepTag = Math.random().toString(36).slice(2, 10);
  /** Conflict copies made (Sync now says how many it made). */
  #conflicts = 0;
  /** Changes kept here that could not be put back (their bytes shorter than kept): carried in each list written, never deleted. */
  readonly #orphans: Waiting["files"] = [];
  /** Why objects cannot be read now (the storage's download limit), as last logged. */
  #readsWhy = "";

  readonly #dev: bigint;
  readonly #what: string;

  constructor(o: CloudOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#dev = o.dev ?? DEV;
    this.#what = o.what ?? "/home";
    if (o.provider) this.#named(o.provider);
    this.root = this.#dir("", null, true);
  }

  /** The provider's word ("dropbox" until a token names another). */
  get kind(): string { return this.#kind; }
  #named(kind: string): void { this.#kind = kind; this.#who = STORAGE_KINDS.find((k) => k.id === kind)?.name ?? kind; }

  #dir(name: string, parent: DirNode | null, remote: boolean): DirNode {
    return { kind: "directory", name, parent, ino: this.#ino++, mtimeMs: this.#now(), mode: 0o755, children: new Map(), remote };
  }
  #file(name: string, parent: DirNode, e?: CloudEntry): FileNode {
    const size = e?.size ?? 0, mtime = e?.modified ?? this.#now();
    return {
      kind: "regular", name, parent, ino: this.#ino++, mtimeMs: mtime, mode: 0o644, size, data: e ? null : new Uint8Array(0), dirty: !e, version: 0, changedAt: this.#now(),
      rev: e?.rev ?? null, hash: e?.hash ?? null, rsize: size, rmtime: mtime, saved: e ? 0 : -1, writers: 0, opens: 0, uploading: null, loading: null,
    };
  }

  /** Disconnected: the request for changes is ended, and nothing more is saved or kept in the browser. */
  close(): void {
    this.#closed = true;
    this.#poll?.abort();
    this.#poll = null;
    this.#pollOut = -Infinity;
    for (const t of [this.#timer, this.#saveTimer]) if (t) clearTimeout(t);
    this.#timer = this.#saveTimer = null;
  }

  /**
   * Disconnected: closed, and everything this browser kept of the account (contents, listing, cursor) forgotten, but the
   * changes kept waiting (ADR 0102), which the cache never forgets: brought up to date here first if this tree holds them,
   * and left as they are, unread, by a tree never started in this visit.
   */
  async forget(): Promise<void> {
    this.close();
    if (this.#account && this.#keeping) await this.#keepNow(true);
    if (this.#account) await this.#o.cache?.forget(this.#account);
  }

  /** Whose account this tree is (the provider's word for it: for a bucket, its endpoint, bucket and folder), "" before a token says. */
  get account(): string { return this.#account; }

  /** Keeps contents in the browser by hash (not once disconnected, when what was kept is being forgotten). */
  #keepBlob(hash: string, data: Uint8Array): void {
    if (!this.#closed && data.length <= WHOLE_MOST) void this.#o.cache?.put(this.#account, hash, data);
  }

  /** A node's path in Dropbox's terms: "" for the root, "/a/b" below it. */
  pathOf(node: Node): string {
    const parts: string[] = [];
    for (let n: Node | null = node; n && n.parent; n = n.parent) parts.unshift(n.name);
    return parts.length ? `/${parts.join("/")}` : "";
  }

  // --- The page: tokens ---------------------------------------------------------------------------------

  /** Takes what the page says. */
  receive(m: ToCloudFs): void {
    if (m.op === "hello" || m.op === "folder" || m.op === "folders" || m.op === "keep-waiting") return;
    // (A resume's card is up: the bytes of whole files fetched are told from now until it goes.)
    if (m.op === "fetching") { this.#watched = m.on ? 0 : -1; return; }
    if (m.op === "flush") {
      const id = m.id;
      void this.flush().then((left) => this.#o.post({ op: "flushed", id, left }));
      return;
    }
    if (m.account) this.#account = m.account;
    this.#endpoints = m.endpoints;
    if (!this.#api) this.#named(m.provider ?? "dropbox");
    if (m.op === "token") {
      this.#token = m.token;
      this.#asking?.resolve(m.token);
      this.#asking = null;
      if (this.state !== "online") { this.#setState("online"); this.#synced = 0; this.#tried = 0; this.#kick(0); }
    } else {
      this.#token = null;
      const e = new CloudError(m.why === "offline" ? "offline" : "auth", m.why === "offline" ? `${this.#who} could not be reached` : `connect to ${this.#who} again`, 0, this.#who);
      this.#asking?.reject(e);
      this.#asking = null;
      this.#setState(m.why === "offline" ? "offline" : "reconnect");
    }
  }

  /** A token: the one held unless it is `stale`, else the page's next. */
  #tokenFor(stale?: string): Promise<string> {
    if (this.#token && this.#token !== stale) return Promise.resolve(this.#token);
    if (this.state === "reconnect" && !stale) return Promise.reject(new CloudError("auth", `connect to ${this.#who} again`, 0, this.#who));
    if (!this.#asking) {
      let resolve!: (t: string) => void, reject!: (e: unknown) => void;
      const promise = new Promise<string>((a, b) => { resolve = a; reject = b; });
      this.#asking = { promise, resolve, reject };
      this.#o.post({ op: "token-please", ...(stale ? { stale } : {}) });
    }
    return this.#asking.promise;
  }

  #setState(state: State): void {
    if (this.state === state) return;
    this.state = state;
    this.#o.post({ op: "state", state });
    this.#report();
    if (state === "offline") this.#o.log(`${this.#who} cannot be reached: ${this.#what} is the copy kept in this browser, read-only, until it can`, 4);
    if (state === "reconnect") this.#o.log(`${this.#who} refuses the token: connect again (the bar at the top of the page)`, 4);
    if (state === "online") this.#o.log(`${this.#who} is reachable: ${this.#what} is writable`);
  }

  // --- Keeping the tree up to date ----------------------------------------------------------------------

  /** The first use: a token (and whose account), the listing kept in this browser, if any. */
  #start(): Promise<FsErrno | null> {
    return this.#starting ??= (async () => {
      try { await this.#tokenFor(); } catch { /* the page said why: its state is set */ }
      if (!this.#endpoints) { this.#starting = null; return "access"; }
      const make = PROVIDERS[this.#kind];
      if (!make) { this.#starting = null; return "access"; }
      try {
        this.#api = await make(this.#o.fetch, this.#endpoints, (stale) => this.#tokenFor(stale), this.#o.sleep, (m, level) => this.#o.log(m, level), this.#now);
      } catch (e) {
        // (The provider's code could not be fetched: offline at its first use. Asked again at the next.)
        this.#starting = null;
        this.#o.log(`${this.#who}: ${e instanceof Error ? e.message : String(e)}`, 3);
        return "io";
      }
      const saved = this.#account ? await this.#o.cache?.loadTree(this.#account) : null;
      // (A provider that names files by id takes its ids back first: without them the listing kept is asked for afresh.)
      if (saved && this.#api.restore && saved.ids === undefined) saved.cursor = "";
      else if (saved) this.#api.restore?.(saved.ids);
      if (saved) {
        for (const [path, tag, rev, hash, size, modified] of saved.entries) this.#apply({ tag, path, name: path.slice(path.lastIndexOf("/") + 1), ...(rev ? { rev } : {}), ...(hash ? { hash } : {}), ...(size !== undefined ? { size } : {}), ...(modified !== undefined ? { modified } : {}) });
        this.#cursor = saved.cursor || null;
        // (What was removed here and not yet deleted there goes on its way again.)
        for (const [path, tag, rev] of saved.deletes ?? []) this.#deletes.set(key(path), { path, tag, rev: rev ?? null, sending: false });
        if (this.#deletes.size) { this.#report(); this.#kick(0); }
      }
      // (Whatever the choice is now: what an earlier visit kept is never dropped.)
      await this.#takeWaiting();
      return null;
    })();
  }

  /**
   * Before the tree is used: up to date (or, offline, as kept); null, or why it cannot be used. For a provider with no
   * list of changes, the directory the use is in (`base` and `path`: the one holding its last name, or the directory
   * itself) is what is brought up to date.
   */
  async #fresh(base?: DirNode, path = ""): Promise<FsErrno | null> {
    const why = await this.#start();
    if (why) return why;
    if (this.state === "reconnect") return "access";
    if (this.#api?.listDir && this.#cursor) {
      if (base) await this.#lookAlong(base, path);
      return (this.state as State) === "reconnect" ? "access" : null;
    }
    const now = this.#now();
    if (now - this.#synced < FRESH_MS || this.#heard(now)) return null;
    if (this.state === "offline" && now - this.#tried < OFFLINE_RETRY_MS) return null;
    await this.#sync();
    return (this.state as State) === "reconnect" ? "access" : null;
  }

  /** When a provider with no list of changes last listed each directory (or the whole folder: #listedAt), and the looks under way. */
  readonly #looked = new WeakMap<DirNode, number>();
  readonly #looking = new Map<DirNode, Promise<void>>();
  #listedAt = -Infinity;

  /**
   * The directory a use at `path` from `base` is in, looked at if its listing is older than the provider's freshMs; a
   * directory on the way that does not have the next name is looked at first (it may have been made elsewhere).
   */
  async #lookAlong(base: DirNode, path: string): Promise<void> {
    const parts = path.split("/").filter((p) => p && p !== ".");
    let d = base;
    for (const [i, part] of parts.entries()) {
      if (i === parts.length - 1) break;
      if (part === "..") { d = d.parent ?? d; continue; }
      let next = d.children.get(key(part));
      if (!next || next.kind !== "directory") { await this.#look(d); next = d.children.get(key(part)); }
      if (!next || next.kind !== "directory") return;
      d = next;
    }
    if (parts.at(-1) === "..") d = d.parent ?? d;
    await this.#look(d);
  }

  /** One directory listed again (a delimiter listing), unless its listing is fresh; one look at a time for each. */
  async #look(d: DirNode, force = false): Promise<void> {
    const api = this.#api;
    if (!api?.listDir || d.gone || this.#closed || (!d.remote && d !== this.root)) return;
    const now = this.#now();
    if (!force && now - (this.#looked.get(d) ?? this.#listedAt) < (api.freshMs ?? FRESH_MS)) return;
    if (this.state === "offline" && now - this.#tried < OFFLINE_RETRY_MS) return;
    let p = this.#looking.get(d);
    if (!p) {
      p = (async () => {
        while (this.#mutating > 0 || this.#syncing) { if (this.#syncing) await this.#syncing; else await new Promise<void>((done) => this.#drained.push(done)); }
        this.#tried = this.#now();
        try {
          this.#takeDir(d, await api.listDir!(this.pathOf(d)));
          this.#setState("online");
          this.#saveSoon();
        } catch (e) {
          this.#failedWith(e, `listing ${this.pathOf(d) || "/"}`);
        }
      })().finally(() => this.#looking.delete(d));
      this.#looking.set(d, p);
    }
    await p;
  }

  /** A directory and those under it to be looked at again at their next use (a provider with no list of changes). */
  #stale(d: DirNode): void {
    this.#looked.set(d, -Infinity);
    for (const c of d.children.values()) if (c.kind === "directory") this.#stale(c);
  }

  /** A directory's entries as the provider has them now, taken in: what it held there and is no longer named is gone. */
  #takeDir(d: DirNode, entries: CloudEntry[]): void {
    this.#looked.set(d, this.#now());
    this.#applyPage(entries);
    const named = new Set(entries.map((e) => key(e.path.slice(e.path.lastIndexOf("/") + 1))));
    for (const c of [...d.children.values()]) {
      if (named.has(key(c.name))) continue;
      if (c.kind === "regular" ? c.rev !== null : c.remote) this.#removeRemote(c);
    }
  }

  /**
   * The listing is up to date by the longpoll's word: a request for changes after a cursor the tree has caught up with is
   * out at Dropbox, made within its time, and has not answered. (Not before the first is made, after one fails, while
   * backing off, or once one has answered until the changes are fetched and the next is made: then the FRESH_MS look.)
   */
  #heard(now: number): boolean {
    return this.#poll !== null && this.state === "online" && now - this.#pollOut < LONGPOLL_LIVE_MS;
  }

  /** Brings the tree up to date with Dropbox's changes (or its whole listing, the first time): never while a change of ours is under way. */
  #sync(): Promise<void> {
    return this.#syncing ??= (async () => {
      while (this.#mutating > 0) await new Promise<void>((done) => this.#drained.push(done));
      this.#tried = this.#now();
      const dbx = this.#api!;
      try {
        if (this.#cursor && dbx.listDir && !this.#relist) this.#takeDir(this.root, await dbx.listDir(""));
        else if (this.#cursor) {
          try {
            for (let more = true; more;) {
              const page = await dbx.listMore(this.#cursor);
              this.#applyPage(page.entries);
              this.#cursor = page.cursor;
              more = page.more;
            }
          } catch (e) {
            if (!(e instanceof CloudError && e.kind === "call" && /reset/.test(e.summary))) throw e;
            this.#cursor = null;
          }
        }
        if (!this.#cursor || this.#relist) {
          const seen = new Set<Node>([this.root]);
          let page = await dbx.listAll();
          for (;;) {
            this.#applyPage(page.entries, seen);
            if (!page.more) break;
            page = await dbx.listMore(page.cursor);
          }
          this.#cursor = page.cursor;
          this.#relist = false;
          this.#listedAt = this.#now();
          this.#sweep(this.root, seen);
          const hashes = new Set<string>();
          const walk = (d: DirNode) => { for (const c of d.children.values()) if (c.kind === "directory") walk(c); else if (c.hash) hashes.add(c.hash); };
          walk(this.root);
          void this.#o.cache?.keep(this.#account, hashes);
        }
        this.#synced = this.#now();
        this.#looks += 1;
        this.#setState("online");
        this.#saveSoon();
      } catch (e) {
        this.#failedWith(e, "the listing");
      }
    })().finally(() => { this.#syncing = null; this.#listen(); });
  }

  /**
   * While online, a request waits at Dropbox for a change after the cursor; when one comes, the changes are fetched
   * (and told to the watches) and it waits again. It stops offline, without a token, on disconnecting, and after a
   * failure (the next look that succeeds starts it again, after a pause if Dropbox refused it).
   */
  #listen(): void {
    if (this.#poll || this.#closed || !this.#api || !this.#cursor || this.state !== "online" || this.#now() - this.#pollFailed < LONGPOLL_RETRY_MS) return;
    // (A provider with no list of changes is never asked on a timer: a directory is looked at when it is used.)
    if (this.#api.listDir) return;
    const stop = this.#poll = new AbortController();
    const dbx = this.#api;
    if (!dbx.longpoll) return this.#pollEvery(stop);
    void (async () => {
      try {
        while (!stop.signal.aborted && this.state === "online" && this.#cursor) {
          this.#pollOut = this.#now();
          let r: Awaited<ReturnType<NonNullable<CloudProvider["longpoll"]>>>;
          try { r = await dbx.longpoll!(this.#cursor, LONGPOLL_S, stop.signal); } finally { if (this.#poll === stop) this.#pollOut = -Infinity; }
          if (stop.signal.aborted) break;
          if (r.changes) {
            // (Mostly this tree's own saves and copies told back while it makes them: a moment's wait gathers them into one look. Uses do
            // not wait for the look, the listing being no older than FRESH_MS; changes do, as for any look.)
            if (this.pending > 0 || this.#copies.size > 0 || this.#now() - this.#copiedAt < ECHO_MS) await (this.#o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(ECHO_MS);
            if (stop.signal.aborted) break;
            await this.#sync();
          }
          if (r.backoff) await (this.#o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(r.backoff * 1000);
        }
      } catch (e) {
        if (!stop.signal.aborted && !(e instanceof CloudError && e.kind === "offline")) {
          this.#pollFailed = this.#now();
          this.#o.log(`waiting for changes in ${this.#who}: ${e instanceof Error ? e.message : String(e)}`, 4);
        }
      } finally {
        if (this.#poll === stop) this.#poll = null;
      }
    })();
  }

  /**
   * A provider with no longpoll: its changes are asked for every POLL_MS while online (a look made meanwhile for a use
   * counts), so open viewers hear of what changed elsewhere. Stopped as the longpoll is; uses still look first if the
   * listing is older than FRESH_MS.
   */
  #pollEvery(stop: AbortController): void {
    void (async () => {
      try {
        while (!stop.signal.aborted && this.state === "online" && this.#cursor) {
          const looks = this.#looks;
          await new Promise<void>((done) => {
            const timer = setTimeout(done, this.#o.pollMs ?? POLL_MS);
            stop.signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
          });
          if (stop.signal.aborted) break;
          if (this.#looks === looks) await this.#sync();
        }
      } finally {
        if (this.#poll === stop) this.#poll = null;
      }
    })();
  }

  /** What a failure says about the provider: offline, or the token gone (anything else is logged). */
  #failedWith(e: unknown, what: string): void {
    if (e instanceof CloudError && e.kind === "offline") { this.#setState("offline"); if (this.pending > 0) this.#startKeeping(); }
    else if (e instanceof CloudError && e.kind === "auth") {
      // (Why, where the provider says more than that the token is refused: a wrong key, a bucket not there.)
      if (!/^(connect to|the token)/.test(e.summary)) this.#o.log(`${what}: ${e.message}`, 3);
      this.#token = null;
      this.#setState("reconnect");
    } else if (e instanceof CloudError && e.kind === "busy" && /^download_limit/.test(e.summary)) {
      // (Its download limit for today: what this browser keeps can still be read, and what is saved still goes; the rest cannot be read.)
      const why = e.summary.replace(/^download_limit: /, "");
      if (why !== this.#readsWhy) { this.#readsWhy = why; this.#o.log(`${this.#who}: ${why}: a file this browser has not kept cannot be read until it is lifted`, 3); }
    } else if (e instanceof CloudError && e.kind === "busy" && /^over_limit/.test(e.summary)) {
      // The storage is full or over its limit: what waits stays here, the page says why, and it is tried again later.
      const why = e.summary.replace(/^over_limit: /, "");
      if (why !== this.#heldWhy) { this.#heldWhy = why; this.#o.log(`${this.#who}: ${why}: what waits to be saved is kept here and tried again later`, 3); this.#reported = ""; this.#report(); }
      this.#startKeeping();
    } else {
      this.#o.log(`${what}: ${e instanceof Error ? e.message : String(e)}`, 4);
      if (e instanceof CloudError && e.kind === "busy") this.#startKeeping();
    }
  }
  /** Why saving is held while the provider can be reached (full, or over its limit for today): "" when it is not. */
  #heldWhy = "";
  /** Refused as busy: no upload starts before this. */
  #busyUntil = -Infinity;

  // --- Changes kept in the browser while the provider refuses them (ADR 0102) -----------------------------

  /** The provider refuses changes for now (over its limit, or busy), and they are kept here. */
  #holding(): boolean { return this.#keeping && (this.#heldWhy !== "" || this.#now() < this.#busyUntil || this.state === "offline"); }

  /** Whether this provider keeps refused changes in this browser (Configure's choice; unsaid, KEEPS_WAITING's). */
  #keepsOn(): boolean { return this.#o.keeps ? this.#o.keeps(this.#kind) : KEEPS_WAITING.has(this.#kind); }

  /** A refusal for now (a cap, a quota, a slow-down): from here on, what waits is kept in the browser's private storage. */
  #startKeeping(): void {
    if (this.#keeping || !this.#keepsOn() || !this.#o.cache?.saveWaiting || !this.#account || this.#closed) return;
    this.#keeping = true;
    this.#o.log(`${this.#who} refuses changes for now: they are kept in this browser and sent by themselves when it takes them again (another browser does not see them until then, and clearing this browser's data loses them)`, 3);
    this.#keepSoon(true);
  }

  /**
   * What waits may have changed: written to the browser's storage after a moment. `more`: something was added (a file
   * changed, a delete, a folder), so the page is told it is not all kept until then.
   */
  #keepSoon(more: boolean): void {
    if (!this.#keeping) return;
    if (more) {
      this.#keepAsked += 1;
      if (this.#keptAll) { this.#keptAll = false; this.#report(); }
    }
    if (this.#keepTimer) return;
    this.#keepTimer = setTimeout(() => { this.#keepTimer = null; void this.#keepNow(); }, KEEP_MS);
  }

  /** Writes what waits (only the bytes of files not yet kept as they are), or forgets it all once nothing waits. */
  #keepNow(force = false): Promise<void> {
    if (this.#keepWriting) return this.#keepWriting.then(() => this.#keepNow(force));
    const cache = this.#o.cache;
    if (!this.#keeping || !cache?.saveWaiting || !cache.putWaiting || !this.#account || (this.#closed && !force)) return Promise.resolve();
    return this.#keepWriting = (async () => {
      const asked = this.#keepAsked, account = this.#account;
      const w: Waiting = { at: this.#now(), why: this.#heldWhy, files: [], folders: [], deletes: [] };
      const names = new Map<FileNode, string>();
      const walk = (d: DirNode) => {
        for (const c of d.children.values()) {
          if (c.kind === "directory") { if (!c.remote) w.folders.push(this.pathOf(c)); walk(c); continue; }
          if (!c.dirty || c.gone || !c.data) continue;
          const name = this.#keptNames.get(c)?.startsWith(`${this.#keepTag}-${c.ino}-${c.version}`) ? this.#keptNames.get(c)! : `${this.#keepTag}-${c.ino}-${c.version}`;
          names.set(c, name);
          w.files.push([this.pathOf(c), c.rev, c.mtimeMs, c.mode, name, c.size]);
        }
      };
      walk(this.root);
      w.deletes = [...this.#deletes.values()].map((d) => [d.path, d.tag, d.rev]);
      try {
        // (Only once nothing at all waits: a file still open for writing, or one the provider refused, keeps its bytes.)
        w.files.push(...this.#orphans);
        if (w.files.length + w.folders.length + w.deletes.length === 0) {
          await cache.saveWaiting!(account, null);
          this.#keptText = "";
          this.#keeping = false;
          this.#keptNames.clear();
          this.#keptAll = false;
          this.#o.log(`everything kept in this browser for ${this.#who} is saved there`, 4);
          this.#report();
          return;
        }
        for (const [f, name] of names) {
          // (A name already kept holds these very bytes: its inode and version have not changed.)
          if (this.#keptNames.get(f) === name) continue;
          await cache.putWaiting!(account, name, f.data!.slice(0, f.size));
          this.#keptNames.set(f, name);
        }
        // (The same list as last written, but its time: not written again.)
        const text = JSON.stringify({ ...w, at: 0, why: "" });
        if (text !== this.#keptText || this.#keepFailed) await cache.saveWaiting!(account, w);
        this.#keptText = text;
        for (const f of [...this.#keptNames.keys()]) if (!names.has(f)) this.#keptNames.delete(f);
        if (this.#keepFailed) { this.#keepFailed = false; this.#o.log(`what waits for ${this.#who} is kept in this browser again`, 3); }
        // (A file still open for writing is kept as it is now; like any, it counts as waiting only once closed.)
        this.#keptAll = this.#keepAsked === asked;
      } catch (e) {
        // The browser's own storage is full (or refuses): what waits is in this page alone, as for the other providers.
        this.#keptAll = false;
        if (!this.#keepFailed) {
          this.#keepFailed = true;
          this.#o.log(`the browser's own storage will not keep what waits for ${this.#who} (${e instanceof Error ? e.message : String(e)}): it is in this page alone, so keep it open until it is saved`, 3);
        }
      }
      this.#report();
    })().finally(() => { this.#keepWriting = null; });
  }

  /** At the start: what an earlier visit kept here, put back as changes waiting, and sent as soon as the provider takes them. */
  async #takeWaiting(): Promise<void> {
    const cache = this.#o.cache;
    if (!cache?.loadWaiting || !cache.getWaiting || !this.#account) return;
    const w = await cache.loadWaiting(this.#account);
    if (!w) return;
    const parts = (path: string) => path.split("/").filter(Boolean);
    for (const [path, tag, rev] of w.deletes) {
      this.#deletes.set(key(path), { path, tag, rev, sending: false });
      const n = this.#find(parts(path));
      if (n && n !== this.root && (tag === "folder" ? n.kind === "directory" : n.kind === "regular" && n.rev === rev)) this.#detach(n);
    }
    const dirAt = (path: string): DirNode | null => {
      let d: DirNode = this.root;
      for (const p of parts(path)) {
        const next = d.children.get(key(p));
        if (next?.kind === "regular") return null;
        if (!next) { const made = this.#dir(p, d, false); d.children.set(key(p), made); this.#queue.add(made); d = made; } else d = next;
      }
      return d;
    };
    for (const path of w.folders) { const d = dirAt(path); if (d && d !== this.root && !d.remote) this.#queue.add(d); }
    let lost = 0;
    for (const entry of w.files) {
      const [path, base, modified, mode, name, size] = entry;
      const data = await cache.getWaiting(this.#account, name);
      if (!data) { lost += 1; this.#o.log(`${path}: what this browser kept to save to ${this.#who} is gone`, 3); continue; }
      if (data.length < size) {
        // (Shorter than it was kept: never sent as it is, and never deleted either: it stays kept, and is said where.)
        this.#orphans.push(entry);
        this.#o.log(`${path}: what this browser kept to save to ${this.#who} is shorter than it was (${data.length} of ${size} bytes): not sent, and still kept in this browser's storage as ${name}`, 3);
        continue;
      }
      // Its place: where it was, or, where a file is now on the way or a directory at the name, beside it under a conflict
      // name in the nearest directory that is there. Never dropped for want of a place.
      let at = path.lastIndexOf("/"), parent = dirAt(path.slice(0, at));
      let leaf = path.slice(at + 1);
      if (!parent || parent.children.get(key(leaf))?.kind === "directory") {
        const parts = path.split("/").filter(Boolean);
        let d: DirNode = this.root;
        for (const p of parts.slice(0, -1)) { const next = d.children.get(key(p)); if (next?.kind !== "directory") break; d = next; }
        parent = d;
        leaf = conflictName(`/${parts.at(-1)!}`, this.#now()).slice(1);
        for (let i = 2; parent.children.has(key(leaf)); i++) leaf = conflictName(`/${parts.at(-1)!}`, this.#now()).slice(1).replace(/\)(\.[^.]*)?$/, ` ${i})$1`);
        this.#o.log(`${path} has no place now (a file or a directory is in the way): what this browser kept goes as ${this.pathOf(parent)}/${leaf}`, 3);
        at = -1;
      }
      let f = parent.children.get(key(leaf));
      if (f?.kind === "directory") { this.#orphans.push(entry); continue; }
      if (!f) { f = this.#file(leaf, parent); parent.children.set(key(f.name), f); }
      this.#letGo(f);
      Object.assign(f, { data, size, rev: at < 0 ? null : base, mtimeMs: modified, mode, dirty: true, changedAt: -Infinity });
      f.version += 1;
      this.#keptNames.set(f, name);
      this.#queue.add(f);
    }
    this.#keeping = true;
    this.#keptAll = lost === 0 && this.#orphans.length === 0;
    this.#heldWhy = "";
    this.#o.log(`${w.files.length + w.folders.length + w.deletes.length - lost} change(s) kept in this browser since ${new Date(w.at).toISOString().slice(0, 16).replace("T", " ")} go to ${this.#who} now${w.why ? ` (they waited because ${w.why})` : ""}`, 3);
    if (lost) this.#keepSoon(true);
    this.#report();
    this.#kick(0);
  }

  /**
   * Sync now (Configure ▸ Storage): what waits is sent at once, whatever pause a refusal set, then the tree is brought up
   * to date with the provider (its changes; for one with no list of changes, its whole listing again). What came of
   * it, in a sentence.
   */
  async syncNow(): Promise<string> {
    const why = await this.#start();
    if (why || !this.#api) return `${this.#who} cannot be asked now (${why ?? "not connected"}).`;
    if (this.state === "reconnect") return `${this.#who} refuses the connection: connect it again first.`;
    const before = this.pending, conflicts = this.#conflicts;
    this.#busyUntil = -Infinity;
    this.#deleteRetryAt = 0;
    this.#heldWhy = "";
    this.#api.release?.();
    if (this.state === "offline") { this.#synced = 0; this.#tried = 0; }
    // (Offline: a look first, which finds whether it can be reached again.)
    if (this.state === "offline") await this.#sync();
    // (Files the provider refused, kept here for that: tried again too.)
    const walk = (d: DirNode) => { for (const c of d.children.values()) if (c.kind === "directory") walk(c); else if (c.dirty && !c.gone && !c.uploading && c.writers === 0 && !this.#queue.has(c)) { c.lost = false; this.#queue.add(c); } };
    walk(this.root);
    const left = await this.flush();
    let looked = "";
    if (this.state === "online") {
      // (The whole listing again for a provider with no list of changes; the one kept stands until it has come.)
      if (this.#api.listDir) this.#relist = true;
      await this.#sync();
      looked = (this.state as State) === "online" ? ` Brought up to date with ${this.#who}.` : "";
    }
    const made = this.#conflicts - conflicts;
    const st = this.state as State;
    const held = this.#heldWhy || (st === "offline" ? `${this.#who} cannot be reached` : st === "reconnect" ? `${this.#who} refuses the connection` : "");
    return `Sent ${Math.max(0, before - left)} change${before - left === 1 ? "" : "s"}.${left ? ` Still waiting: ${left}${held ? ` (${held})` : ""}.` : " Nothing waits."}${made ? ` ${made} changed elsewhere meanwhile: kept beside as conflict copies.` : ""}${looked}`;
  }

  /** What waits to be saved, for Configure: "" when nothing does; else why, whether it is kept here, and each change. */
  waitingList(): string {
    if (this.pending === 0) return "";
    const lines: string[] = [];
    for (const d of this.#deletes.values()) lines.push(`${d.path}\tdelete`);
    const walk = (d: DirNode) => {
      for (const c of d.children.values()) {
        if (c.kind === "directory") { if (!c.remote && this.#queue.has(c)) lines.push(`${this.pathOf(c)}\tfolder`); walk(c); }
        else if (c.dirty && !c.gone) lines.push(`${this.pathOf(c)}\t${c.rev === null ? "new" : "changed"}`);
      }
    };
    walk(this.root);
    const why = this.#heldWhy || (this.state === "offline" ? `${this.#who} cannot be reached` : this.state === "reconnect" ? `${this.#who} refuses the connection` : "");
    return [`${why}\t${this.#keeping && this.#keptAll ? "kept" : "page"}`, ...lines].join("\n");
  }

  /**
   * Discard waiting changes (Configure ▸ Storage, after asking): what waits is dropped, never sent, in this page and in
   * this browser's storage, and the tree is brought back to what the provider has (its whole listing again). A file
   * still open for writing, or being sent now, is left alone. What came of it, in a sentence.
   */
  async discardWaiting(): Promise<string> {
    const why = await this.#start();
    if (why || !this.#api) return `${this.#who} cannot be asked now (${why ?? "not connected"}).`;
    while (this.#mutating > 0) await new Promise<void>((done) => this.#drained.push(done));
    let n = this.#deletes.size, kept = 0;
    this.#deletes.clear();
    this.#orphans.length = 0;
    const walk = (d: DirNode) => {
      for (const c of [...d.children.values()]) {
        if (c.kind === "directory") {
          walk(c);
          if (!c.remote) { if (this.#queue.has(c)) n += 1; this.#detach(c); }
          continue;
        }
        if (!c.dirty || c.gone || c.uploading || c.writers > 0) { if (c.dirty && !c.gone) kept += 1; continue; }
        n += 1;
        if (c.rev === null) { this.#detach(c); continue; }
        // (Back to the provider's revision: its bytes fetched again when next read.)
        this.#queue.delete(c);
        this.#letGo(c);
        Object.assign(c, { dirty: false, lost: false, data: null, size: c.rsize, mtimeMs: c.rmtime });
        c.version += 1;
        told(c, K.modify);
      }
    };
    walk(this.root);
    if (this.#keeping) {
      await this.#keepWriting;
      await this.#o.cache?.saveWaiting?.(this.#account, null).catch(() => {});
      this.#keeping = false;
      this.#keptNames.clear();
      this.#keptText = "";
      this.#keptAll = false;
    }
    this.#heldWhy = "";
    this.#failed = [];
    this.#o.log(`${n} change(s) waiting for ${this.#who} discarded`, 3);
    // (The provider's listing again, so that what was deleted here comes back: offline, a look finds whether it can be reached.)
    if (this.state === "offline") { this.#synced = 0; this.#tried = 0; }
    if (this.#api.listDir) this.#relist = true; else this.#cursor = null;
    if (this.state !== "reconnect") await this.#sync();
    this.#report();
    return `Discarded ${n} change${n === 1 ? "" : "s"}.${kept ? ` ${kept} still being written or sent ${kept === 1 ? "was" : "were"} left.` : ""}${this.state === "online" ? ` Brought up to date with ${this.#who}.` : ` ${this.#who} cannot be reached: brought up to date once it can.`}`;
  }

  /**
   * A change of ours to Dropbox: never while the tree is being brought up to date, or a directory is being listed (whose
   * answer, asked before the change, would cross it: a file just saved shown gone or as it was, one just deleted back).
   */
  async #mutate<T>(f: () => Promise<T>): Promise<T> {
    while (this.#syncing || this.#looking.size) await (this.#syncing ?? Promise.allSettled([...this.#looking.values()]));
    this.#mutating += 1;
    try { return await f(); } finally {
      if (--this.#mutating === 0) for (const done of this.#drained.splice(0)) done();
    }
  }

  /** A file being changed or saved here is left alone by changes from elsewhere: its upload finds out (a conflict). */
  #busy(n: Node): boolean {
    if (n.kind === "regular") return n.dirty || n.uploading !== null || n.writers > 0;
    for (const c of n.children.values()) if (this.#busy(c)) return true;
    return false;
  }

  #find(parts: string[]): Node | null {
    let n: Node = this.root;
    for (const p of parts) {
      if (n.kind !== "directory") return null;
      const next = n.children.get(key(p));
      if (!next) return null;
      n = next;
    }
    return n;
  }

  /** A page of Dropbox's listing or changes, taken into the tree. */
  #applyPage(entries: CloudEntry[], seen?: Set<Node>): void {
    if (this.#deletes.size) {
      // (A path may come more than once, as it was and as it is: where something removed here waits to be deleted, only
      // the last decides whether it changed elsewhere since.)
      this.#pageLast = new Map();
      for (const e of entries) this.#pageLast.set(key(e.path), e);
    }
    try { for (const e of entries) this.#apply(e, seen); } finally { this.#pageLast = null; }
  }

  /** One entry of Dropbox's listing or changes, taken into the tree (`seen` collects what a whole listing names). */
  #apply(e: CloudEntry, seen?: Set<Node>): void {
    const parts = e.path.split("/").filter(Boolean);
    if (parts.length === 0) return;
    if (e.tag === "deleted") {
      const n = this.#find(parts);
      if (n) this.#removeRemote(n);
      return;
    }
    if (this.#deletes.size && this.#removedHere(e)) return;
    let dir = this.root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.children.get(key(part));
      if (!next || next.kind !== "directory") {
        if (next && this.#busy(next)) return;
        if (next) this.#detach(next);
        next = this.#dir(part, dir, true);
        dir.children.set(key(part), next);
        told(next, K.create);
      }
      next.remote = true;
      seen?.add(next);
      dir = next;
    }
    const name = parts.at(-1)!;
    let node = dir.children.get(key(name));
    if (node && node.kind !== (e.tag === "folder" ? "directory" : "regular")) {
      if (this.#busy(node)) return;
      this.#detach(node);
      node = undefined;
    }
    if (e.tag === "folder") {
      if (!node) { node = this.#dir(name, dir, true); dir.children.set(key(name), node); told(node, K.create); }
      (node as DirNode).remote = true;
    } else if (!node) {
      node = this.#file(name, dir, e);
      dir.children.set(key(name), node);
      told(node, K.create);
    } else {
      const f = node as FileNode;
      if (!this.#busy(f) && f.rev !== e.rev) {
        f.rev = e.rev ?? null;
        if (f.hash !== (e.hash ?? null)) { this.#letGo(f); f.data = null; }
        f.hash = e.hash ?? null;
        f.size = f.rsize = e.size ?? 0;
        f.mtimeMs = f.rmtime = e.modified ?? this.#now();
        f.ctimeMs = undefined;
        told(f, K.modify);
      }
    }
    seen?.add(node);
  }

  /** Gone from Dropbox: gone here too, but for what is being changed here (which Dropbox no longer has: its upload adds it). */
  #removeRemote(n: Node): void {
    if (n.kind === "regular") {
      if (this.#busy(n)) { n.rev = null; return; }
      this.#detach(n);
      return;
    }
    // (A directory made here and not yet in Dropbox is not the one deleted there: removed, then made again.)
    if (!n.remote && (this.#queue.has(n) || n.making)) return;
    n.remote = false;
    for (const c of [...n.children.values()]) this.#removeRemote(c);
    if (n.children.size === 0) this.#detach(n);
  }

  /** After a whole listing: what Dropbox has that the listing did not name is gone from it. */
  #sweep(dir: DirNode, seen: Set<Node>): void {
    for (const c of [...dir.children.values()]) {
      if (c.kind === "directory") {
        this.#sweep(c, seen);
        if (!seen.has(c) && c.remote) { c.remote = false; if (c.children.size === 0) this.#detach(c); }
      } else if (!seen.has(c) && c.rev !== null) this.#removeRemote(c);
    }
  }

  /** Takes a node out of its directory, as removed. */
  #detach(n: Node): void {
    const parent = n.parent;
    if (parent && parent.children.get(key(n.name)) === n) {
      parent.children.delete(key(n.name));
      parent.mtimeMs = parent.ctimeMs = this.#now();
      tell(parent, K.delete, n.name, n.kind === "directory");
    }
    this.#queue.delete(n);
    if (n.kind === "regular") this.#letGo(n);
    gone(n);
  }

  /** The listing as Dropbox has it, kept in this browser for the next visit (and for offline), a little after it changes. */
  #saveSoon(): void {
    // (Mostly after something was sent or refused again: what waits is no more than was kept, so it is still all kept.)
    this.#keepSoon(false);
    if (this.#closed || !this.#o.cache || !this.#account || !this.#cursor || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      const entries: SavedTree["entries"] = [];
      const walk = (d: DirNode) => {
        for (const c of d.children.values()) {
          if (c.kind === "directory") { if (c.remote) entries.push([this.pathOf(c), "folder"]); walk(c); }
          else if (c.rev) entries.push([this.pathOf(c), "file", c.rev, c.hash ?? undefined, c.rsize, c.rmtime]);
        }
      };
      walk(this.root);
      const deletes = [...this.#deletes.values()].map((d): [string, "file" | "folder", string?] => d.rev ? [d.path, d.tag, d.rev] : [d.path, d.tag]);
      const ids = this.#api?.saved?.();
      void this.#o.cache?.saveTree(this.#account, { cursor: this.#cursor!, ...(ids !== undefined ? { ids } : {}), entries, ...(deletes.length ? { deletes } : {}) });
    }, SAVE_TREE_MS);
  }

  // --- Contents -----------------------------------------------------------------------------------------

  /**
   * A program has begun reading `f` (once for each open descriptor). Reads that go through a directory's files one after
   * another (each the next file's sibling, or a file fetched ahead) fetch the next small files before they are asked for.
   */
  noteRead(f: FileNode): void {
    const dir = f.parent, bytes = this.#ahead.get(f);
    if (bytes !== undefined) { this.#ahead.delete(f); this.#aheadBytes -= bytes; }
    if (!dir) return;
    const s = this.#scan;
    if (s?.last === f) return;
    let window: number;
    if (s && (bytes !== undefined || s.dir === dir)) window = Math.min(AHEAD_FILES, Math.max(2, s.window * 2));
    else if (s && s.window >= 2) window = s.window >> 1;
    else {
      window = 0;
      // (The pattern stopped: what was fetched ahead stays held, but no longer counts.)
      this.#ahead.clear();
      this.#aheadBytes = 0;
    }
    if (!s || s.dir !== dir) {
      this.#ahead.clear();
      this.#aheadBytes = 0;
      const files = [...dir.children.values()].filter((c): c is FileNode => c.kind === "regular");
      this.#scan = { dir, files, at: new Map(files.map((c, i) => [c, i])), last: f, window };
    } else Object.assign(s, { last: f, window });
    this.#readAhead();
  }

  /** Fetches the scan's next small files, within the bounds; never while offline, deleting, or saving at full width. */
  #readAhead(): void {
    const s = this.#scan;
    if (!s || s.window < 1 || this.state !== "online" || this.#closed || !this.#api || this.#deleting || this.#inflight >= PARALLEL) return;
    if (this.#now() < this.#aheadPausedUntil) return;
    for (let i = (s.at.get(s.last) ?? -1) + 1; i < s.files.length; i++) {
      if (this.#ahead.size >= s.window || this.#aheadLoading >= AHEAD_PARALLEL || this.#aheadBytes >= AHEAD_BYTES) return;
      const c = s.files[i]!;
      if (c.gone || c.data || c.loading || c.dirty || c.rev === null || c.size > AHEAD_SIZE_MOST || this.#ahead.has(c)) continue;
      this.#ahead.set(c, c.size);
      this.#aheadBytes += c.size;
      this.#aheadLoading += 1;
      void this.load(c).then((why) => {
        if (why && why !== "noent") { this.#aheadPausedUntil = this.#now() + AHEAD_PAUSE_MS; if (this.#ahead.delete(c)) this.#aheadBytes -= c.size; }
      }).finally(() => { this.#aheadLoading -= 1; this.#readAhead(); });
    }
  }

  /** Contents held: counted, the least recently used of files nobody has open let go past HELD_MOST. */
  #hold(f: FileNode, data: Uint8Array): void {
    this.#letGo(f);
    f.data = data;
    if (f.dirty) return;
    this.#held.set(f, data.length);
    this.#heldBytes += data.length;
    for (const [other, bytes] of this.#held) {
      if (this.#heldBytes <= HELD_MOST) break;
      if (other.opens > 0 || other.dirty || other === f) continue;
      this.#held.delete(other);
      this.#heldBytes -= bytes;
      other.data = null;
    }
  }
  #letGo(f: FileNode): void {
    const bytes = this.#held.get(f);
    if (bytes === undefined) return;
    this.#held.delete(f);
    this.#heldBytes -= bytes;
  }

  /** A file's contents brought here (from the browser's copy if it is that very content, else from Dropbox). */
  load(f: FileNode): Promise<FsErrno | null> {
    if (f.data) {
      const bytes = this.#held.get(f);
      if (bytes !== undefined) { this.#held.delete(f); this.#held.set(f, bytes); }
      return Promise.resolve(null);
    }
    return f.loading ??= (async () => {
      const hash = f.hash;
      if (hash && this.#o.cache) {
        const kept = await this.#o.cache.get(this.#account, hash);
        if (kept && kept.length === f.rsize && f.hash === hash && !f.data) { this.#hold(f, kept); return null; }
      }
      if (f.data) return null;
      try {
        const rev = f.rev;
        const { data, entry } = await this.#api!.downloadWith(this.pathOf(f), undefined, undefined, this.#watched < 0 ? undefined : (n) => this.#fetched(n));
        if (this.#watched >= 0) { this.#watchedAt = 0; this.#fetched(0); }
        if (f.data) return null;
        if (f.rev !== rev) return "again";
        if (entry?.rev && entry.rev !== f.rev) {
          // (Changed in Dropbox since the listing named it, and not yet heard of: what came is that newer revision, taken
          // whole, as a look would have, rather than cut to the old size.)
          if (this.#busy(f)) return "again";
          f.rev = entry.rev;
          f.hash = entry.hash ?? null;
          f.size = f.rsize = entry.size ?? data.length;
          f.mtimeMs = f.rmtime = entry.modified ?? this.#now();
          f.ctimeMs = undefined;
          told(f, K.modify);
        }
        this.#hold(f, data);
        if (f.hash && (f.hash === hash || entry?.hash === f.hash)) this.#keepBlob(f.hash, data);
        return null;
      } catch (e) {
        this.#failedWith(e, `reading ${this.pathOf(f)}`);
        return errnoOf(e);
      }
    })().finally(() => { f.loading = null; });
  }

  /** Bytes of a large file not held here, read from Dropbox. */
  async range(f: FileNode, start: number, end: number): Promise<Result<Uint8Array, FsErrno>> {
    try { return ok(await this.#api!.download(this.pathOf(f), start, end)); } catch (e) { this.#failedWith(e, `reading ${this.pathOf(f)}`); return err(errnoOf(e)); }
  }
  /** Whether a file is read in pieces (large, and not here). */
  inPieces(f: FileNode): boolean { return !f.data && f.size > WHOLE_MOST; }

  // --- Saving -------------------------------------------------------------------------------------------

  /** Changes may be made: Dropbox is reachable, with a token. */
  #writable(): FsErrno | null {
    // (Offline, a provider that keeps what waits in this browser takes changes still: they are kept, and sent when it can be reached.)
    if (this.state === "offline" && this.#keepsOn() && this.#o.cache?.saveWaiting && this.#account) { this.#startKeeping(); return null; }
    return this.state === "offline" ? "rofs" : this.state === "reconnect" ? "access" : null;
  }

  /** A change to a file's contents, here. */
  changed(f: FileNode): void {
    this.#letGo(f);
    f.dirty = true;
    f.version += 1;
    f.changedAt = f.mtimeMs = f.ctimeMs = this.#now();
    told(f, K.modify);
  }

  /** A writer of a file has closed it: it is saved (after a quiet moment) once nobody writes to it. */
  closedWriter(f: FileNode): void {
    f.writers -= 1;
    told(f, K.closeWrite);
    if (f.writers === 0 && f.dirty && !f.gone) this.#want(f);
  }

  #want(n: Node): void {
    this.#queue.add(n);
    this.#kick(QUIET_MS);
    this.#keepSoon(true);
    this.#report();
  }

  #kick(ms: number): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { this.#timer = null; this.#pump(); }, ms);
  }

  /** Starts what can be saved now. */
  #pump(): void {
    if (this.state !== "online") {
      // (Offline: Dropbox is asked again now and then, and the saving goes on when it answers. Without a token: when the page has one.)
      if (this.state === "offline" && this.#queue.size + this.#deletes.size > 0) {
        this.#kick(OFFLINE_RETRY_MS);
        if (this.#api && this.#now() - this.#tried >= OFFLINE_RETRY_MS) void this.#sync().then(() => { if (this.state === "online") this.#pump(); });
      }
      for (const done of this.#afterDeletes.splice(0)) done();
      this.#flushed();
      return;
    }
    const now = this.#now();
    let later = Infinity;
    // Deletes first, a send at a time, and never beside other writes: Dropbox takes a lock for each write, and refuses
    // writes made together as too many. While deletes are due, nothing more is started; they go once nothing is on its way.
    let holding = this.#deleting !== null;
    if (!holding && this.#deletes.size > 0) {
      const wait = Math.max(this.#urgent || this.#deletesNow ? 0 : this.#deletedAt + DELETE_QUIET_MS, this.#deleteRetryAt) - now;
      if (wait > 0) later = wait;
      else {
        holding = true;
        if (this.#inflight === 0) {
          this.#deletesNow = false;
          this.#deleting = this.#sendDeletes().finally(() => {
            this.#deleting = null;
            for (const done of this.#afterDeletes.splice(0)) done();
            this.#saveSoon();
            this.#pump();
          });
        }
      }
    }
    // (Small files ready together are gathered into a batch; while one is on its way, nothing else starts.)
    const batch: FileNode[] = [];
    let batchBytes = 0;
    for (const n of holding || this.#batching ? [] : [...this.#queue]) {
      if (n.gone) { this.#queue.delete(n); continue; }
      // (Not while a delete waits at its name, above it or below it: that goes first.)
      if (this.#deletes.size && this.#deleteAround(n)) continue;
      if (n.kind === "regular") {
        if (n.writers > 0 || !n.dirty) { this.#queue.delete(n); continue; }
        if (n.uploading) continue;
        // (Refused as busy, or the storage over its limit: not before the pause is over, even for a flush.)
        if (now < this.#busyUntil) { later = Math.min(later, this.#busyUntil - now); continue; }
        const wait = n.changedAt + QUIET_MS - now;
        if (wait > 0 && !this.#urgent) { later = Math.min(later, wait); continue; }
        if (this.#api?.can.batch && now >= this.#batchOff && n.size <= DROPBOX_PIECE && batch.length < DROPBOX_BATCH && batchBytes + n.size <= BATCH_BYTES) { batch.push(n); batchBytes += n.size; continue; }
        if (this.#inflight >= PARALLEL) continue;
        this.#queue.delete(n);
        void this.#upload(n);
      } else {
        if (n.remote) { this.#queue.delete(n); continue; }
        // (A file saved in it makes it at Dropbox: only one left empty, and left alone a while, is made by itself.)
        if (this.#holdsWaiting(n)) continue;
        const wait = n.mtimeMs + FOLDER_QUIET_MS - now;
        if (wait > 0 && !this.#urgent) { later = Math.min(later, wait); continue; }
        if (this.#inflight >= PARALLEL) continue;
        this.#queue.delete(n);
        void this.#makeFolder(n);
      }
    }
    if (batch.length > 1 && this.#inflight === 0) {
      for (const f of batch) this.#queue.delete(f);
      void this.#uploadBatch(batch);
    } else if (batch.length === 1 && this.#inflight < PARALLEL) {
      this.#queue.delete(batch[0]!);
      void this.#upload(batch[0]!);
    }
    if (later !== Infinity) this.#kick(later);
    this.#report();
    this.#flushed();
  }

  #holdsWaiting(d: DirNode): boolean {
    // (Not a file still open for writing, which is saved when it is closed, perhaps much later: a program's log. The
    // folder is made now, or it would wait here for as long, "Saving to Dropbox…" shown and a flush never answered.)
    for (const c of d.children.values()) if (c.kind === "directory" ? this.#holdsWaiting(c) || this.#queue.has(c) : c.uploading || (c.dirty && c.writers === 0)) return true;
    return false;
  }

  /** A file's upload, begun: what is sent (as it is now) and what it was made from; `end` ends its `uploading`. */
  #begin(f: FileNode): Sending {
    this.#inflight += 1;
    const it: Sending = { f, version: f.version, path: this.pathOf(f), data: f.data!.slice(0, f.size), base: f.rev, modified: f.mtimeMs, sent: 0, end: () => {} };
    let done!: () => void;
    f.uploading = new Promise<void>((r) => { done = r; });
    this.#sending.add(it);
    // (Said at once, for an fsync's upload too, which does not pass through the queue: a suspend's card shows it.)
    this.#report();
    it.end = () => { this.#sending.delete(it); if (f.uploading) { f.uploading = null; done(); this.#inflight -= 1; } };
    return it;
  }

  async #upload(f: FileNode): Promise<void> {
    const it = this.#begin(f);
    try {
      const entry = await this.#mutate(async () => {
        const send = (base: string | null) => this.#api!.upload(it.path, it.data, base ? { update: base } : "add", it.modified, false, (n) => { it.sent = n; this.#report(); });
        try { return await send(it.base); } catch (e) {
          if (!conflicted(e)) throw e;
          // (Deleted elsewhere since it was read: nothing there to keep beside, so it is saved again as a new file at its
          // name, on the condition that the name is still free; one made there meanwhile makes it a conflict as any.)
          if (e instanceof CloudError && e.summary === "path/conflict/gone") {
            try { return await send(null); } catch (again) { if (!conflicted(again)) throw again; }
          }
          return null;
        }
      });
      if (entry) this.#savedAs(it, entry);
      else await this.#besideIt(it);
    } catch (e) {
      this.#notSaved(it, e);
    } finally {
      it.end();
      this.#saveSoon();
      this.#pump();
    }
  }

  /**
   * Small files as one batch: each an upload session holding all its data, closed (BATCH_SESSIONS at once), then one
   * commit of them all (finish_batch_v2), each entry on the condition of its own revision as a single upload is. Each
   * entry fares alone: saved, kept beside a change made elsewhere, tried again, or reported.
   */
  async #uploadBatch(files: FileNode[]): Promise<void> {
    this.#batching = true;
    const items = files.map((f) => this.#begin(f));
    try {
      const sessions = new Map<Sending, string>();
      let stop: unknown = null, next = 0;
      await Promise.all(Array.from({ length: Math.min(BATCH_SESSIONS, items.length) }, async () => {
        while (stop === null && next < items.length) {
          const it = items[next++]!;
          try { sessions.set(it, await this.#api!.session!(it.data)); it.sent = it.data.length; this.#report(); } catch (e) {
            if (e instanceof CloudError && e.kind === "call") { this.#notSaved(it, e); it.end(); } else stop ??= e;
          }
        }
      }));
      if (stop !== null) throw stop;
      const ready = items.filter((it) => sessions.has(it));
      if (ready.length === 0) return;
      const answers = await this.#mutate(() => this.#api!.commitBatch!(ready.map((it) => ({ session: sessions.get(it)!, size: it.data.length, path: it.path, mode: it.base ? { update: it.base } : "add", modified: it.modified }))));
      for (const [i, it] of ready.entries()) {
        const a = answers[i]!;
        if (typeof a !== "string") this.#savedAs(it, a);
        else if (/^path\/conflict/.test(a)) await this.#besideIt(it).catch((e: unknown) => this.#notSaved(it, e));
        else if (/too_many_write_operations|lookup_failed/.test(a)) this.#notSaved(it, new CloudError("busy", a));
        else this.#notSaved(it, new CloudError("call", a));
        it.end();
      }
    } catch (e) {
      // (The commit refused as a whole: each goes again alone, for a while, so that one refused is told apart.)
      if (e instanceof CloudError && e.kind === "call") { this.#batchOff = this.#now() + 60_000; this.#o.log(`a batch of saves refused: ${e.summary}`, 4); }
      for (const it of items) if (it.f.uploading) this.#notSaved(it, e instanceof CloudError && e.kind === "call" ? new CloudError("busy", e.summary) : e);
    } finally {
      for (const it of items) it.end();
      this.#batching = false;
      this.#saveSoon();
      this.#pump();
    }
  }

  /** Saved as sent: Dropbox's revision is the file's now, and it is clean if nothing was written meanwhile. */
  #savedAs(it: Sending, entry: CloudEntry): void {
    const f = it.f;
    if (this.#heldWhy) { this.#heldWhy = ""; this.#report(); }
    f.rev = entry.rev ?? null;
    f.hash = entry.hash ?? null;
    f.rsize = entry.size ?? it.data.length;
    f.rmtime = it.modified;
    for (let d = f.parent; d; d = d.parent) d.remote = true;
    f.saved = Math.max(f.saved, it.version);
    if (f.version === it.version) {
      f.dirty = false;
      if (f.data && !f.gone) this.#hold(f, f.data);
      if (f.hash) this.#keepBlob(f.hash, it.data);
    }
  }

  /** Changed elsewhere since: what was written here goes beside it, and both are shown. */
  async #besideIt(it: Sending): Promise<void> {
    const f = it.f;
    const entry = await this.#mutate(() => this.#api!.upload(conflictName(it.path, this.#now()), it.data, "add", it.modified, true));
    this.#failed.push(`${it.path}: changed elsewhere meanwhile; what was written here is saved as ${entry.path}`);
    this.#conflicts += 1;
    this.#o.log(`${it.path} changed in ${this.#who} meanwhile: saved as ${entry.path}`, 4);
    f.saved = Math.max(f.saved, it.version);
    if (f.version === it.version && !f.gone) {
      // (Shown as Dropbox has it now: a look made meanwhile may already have passed over its change.)
      this.#detach(f);
      const now = await this.#api!.metadata(it.path).catch(() => null);
      if (now) this.#apply(now);
    } else f.rev = null;
    this.#synced = 0;
    if (f.parent) this.#looked.set(f.parent, -Infinity);
  }

  /** Not saved: tried again later (offline, no token, busy), or, refused, kept here unsaved for the session and reported. */
  #notSaved(it: Sending, e: unknown): void {
    const f = it.f;
    // (Full, kept in this browser: a cure waiting can bring, so it waits, held, as a cap does.)
    if (this.#keepsOn() && e instanceof CloudError && e.kind === "call") e = curable(e, this.#who);
    if (e instanceof CloudError && (e.kind === "offline" || e.kind === "auth" || e.kind === "busy")) {
      this.#failedWith(e, `saving ${it.path}`);
      if (!f.gone) this.#queue.add(f);
      if (e.kind === "busy") { this.#busyUntil = this.#now() + 5000; this.#kick(5000); }
    } else {
      // (Not to be tried again: Dropbox refuses it. It stays here, unsaved, for the session; the next fsync says so.)
      const why = e instanceof CloudError ? e.summary : String(e);
      f.lost = true;
      // A change kept in this browser's storage keeps its bytes there: nothing but the provider taking it, or the user
      // removing it, lets them go. It is tried again at the next start and by Sync now.
      if (this.#keeping && this.#keptNames.has(f)) {
        this.#failed.push(`${it.path}: ${why} (still kept in this browser, tried again at the next start or by Sync now)`);
        this.#o.log(`${it.path} could not be saved to ${this.#who}: ${why}: it stays kept in this browser, and is tried again at the next start or by Sync now`, 3);
        return;
      }
      f.dirty = false;
      this.#failed.push(`${it.path}: ${why}`);
      this.#o.log(`${it.path} could not be saved to ${this.#who}: ${why}`, 3);
    }
  }

  async #makeFolder(d: DirNode): Promise<void> {
    this.#inflight += 1;
    let done!: () => void;
    d.making = new Promise<void>((r) => { done = r; });
    try {
      await this.#mutate(() => this.#api!.createFolder(this.pathOf(d))).catch((e: unknown) => { if (!conflicted(e)) throw e; });
      for (let n: DirNode | null = d; n; n = n.parent) n.remote = true;
    } catch (e) {
      if (e instanceof CloudError && (e.kind === "offline" || e.kind === "auth" || e.kind === "busy")) { this.#failedWith(e, "making a folder"); if (!d.gone) this.#queue.add(d); }
      else this.#o.log(`${this.pathOf(d)}: the folder could not be made in ${this.#who}: ${e instanceof Error ? e.message : String(e)}`, 3);
    } finally {
      d.making = null;
      done();
      this.#inflight -= 1;
      this.#saveSoon();
      this.#pump();
    }
  }

  /** How many changes wait to be saved (deletes among them). */
  get pending(): number { return this.#queue.size + this.#inflight + this.#deletes.size; }

  // --- Deleting, behind ---------------------------------------------------------------------------------

  /** Something removed here that Dropbox has: its delete waits (DELETE_QUIET_MS after the last removal) with the others. */
  #queueDelete(path: string, tag: Del["tag"], rev: string | null): void {
    this.#deletes.set(key(path), { path, tag, rev, sending: false });
    this.#deletedAt = this.#now();
    this.#keepSoon(true);
    if (!this.#timer) this.#kick(DELETE_QUIET_MS);
    this.#report();
    this.#saveSoon();
  }

  /** The deletes waiting at `path` and at the folders above it, nearest last. */
  #deletesOver(path: string): Del[] {
    const parts = key(path).split("/").filter(Boolean), out: Del[] = [];
    for (let i = 1; i <= parts.length; i++) { const d = this.#deletes.get(`/${parts.slice(0, i).join("/")}`); if (d) out.push(d); }
    return out;
  }
  #deletesUnder(path: string): boolean {
    const at = `${key(path)}/`;
    for (const k of this.#deletes.keys()) if (k.startsWith(at)) return true;
    return false;
  }
  /** A delete waits at the node's name, above it or below it. */
  #deleteAround(n: Node): boolean {
    const path = this.pathOf(n);
    return this.#deletesOver(path).length > 0 || this.#deletesUnder(path);
  }

  /** Forgets the deletes at `path` (and under it, with `under`), but one on its way. */
  #dropDeletes(path: string, under: boolean): void {
    const at = key(path);
    for (const [k, d] of [...this.#deletes]) if (!d.sending && (k === at || (under && k.startsWith(`${at}/`)))) this.#deletes.delete(k);
    this.#report();
  }

  /**
   * An entry from Dropbox at a path removed here whose delete has not gone yet. As Dropbox had it when removed (the same
   * revision of a file, or the folder): passed over (true), and still deleted. Newer, or new under a folder removed
   * here: changed elsewhere meanwhile, so it stays: its delete, and those of the folders holding it, are given up, and
   * it is shown again (false). (What else those folders held keeps its own delete.)
   */
  #removedHere(e: CloudEntry): boolean {
    const over = this.#deletesOver(e.path);
    if (over.length === 0) return false;
    const last = this.#pageLast?.get(key(e.path));
    if (last && last !== e) return true;
    const self = over.at(-1)!;
    if (key(self.path) === key(e.path) && self.tag === e.tag && (e.tag === "folder" || self.rev === (e.rev ?? null))) return true;
    for (const d of over) if (!d.sending) this.#deletes.delete(key(d.path));
    this.#o.log(`${e.path} changed in ${this.#who} since it was deleted here: it is kept, and shown again`, 4);
    this.#report();
    return false;
  }

  /**
   * A file made here at a name whose delete has not gone (removed, then made again): the delete is given up, and the new
   * file is saved over Dropbox's as an update of the revision removed, so one changed elsewhere meanwhile still conflicts
   * and is kept. Not under a folder whose delete waits: that one goes first.
   */
  #reuse(f: FileNode): void {
    const path = this.pathOf(f), d = this.#deletes.get(key(path));
    if (!d || d.sending || d.tag !== "file" || this.#deletesOver(path).length !== 1) return;
    this.#deletes.delete(key(path));
    f.rev = d.rev;
    this.#report();
  }

  /** Sends the deletes waiting at, above or below these paths now, and waits for them (a rename needs them gone first). */
  async #deletesFirst(...paths: string[]): Promise<void> {
    const around = () => paths.some((p) => this.#deletesOver(p).length > 0 || this.#deletesUnder(p));
    for (let tries = 0; this.#deletes.size && around() && this.state === "online" && tries < 3; tries++) {
      this.#deletesNow = true;
      const after = new Promise<void>((done) => this.#afterDeletes.push(done));
      this.#pump();
      await after;
    }
  }

  /**
   * The deletes waiting, in as few calls as can be: what a folder deleted with it covers is not sent; one goes alone
   * (delete_v2), more in batches (delete_batch). A file goes on condition that Dropbox still has the revision removed
   * here. A folder cannot be: the listing is brought up to date first, and a folder that gained or changed anything
   * elsewhere since is kept (#removedHere).
   */
  async #sendDeletes(): Promise<void> {
    const stale = () => this.#now() - this.#synced >= FRESH_MS;
    if (this.#api?.listDir && this.state === "online") {
      // (No list of changes: each folder to be deleted is listed as it is now, so what was made in it elsewhere is
      // seen, and kept, before the folder goes. What was removed here is named with its revision and passed over.)
      try {
        for (const d of [...this.#deletes.values()]) {
          if (d.tag !== "folder" || this.#deletesOver(d.path).length !== 1) continue;
          this.#applyPage((await this.#api.listAll(d.path)).entries);
        }
      } catch (e) { this.#failedWith(e, `deleting in ${this.#who}`); return; }
    } else if (stale() && [...this.#deletes.values()].some((d) => d.tag === "folder")) await this.#sync();
    if (this.state !== "online" || !this.#api) return;
    const tops = [...this.#deletes.values()].filter((d) => this.#deletesOver(d.path).length === 1);
    let again = false, deleted = false;
    for (let i = 0; i < tops.length && this.state === "online"; i += DROPBOX_BATCH) {
      const some = tops.slice(i, i + DROPBOX_BATCH);
      for (const d of some) d.sending = true;
      let answers: (string | null)[];
      try {
        answers = await this.#mutate(async () => {
          if (some.length > 1) return this.#api!.removeBatch(some.map((d) => ({ path: d.path, rev: d.tag === "file" ? d.rev : null })));
          const d = some[0]!;
          try { await this.#api!.remove(d.path, d.tag === "file" ? d.rev : null); return [null]; } catch (e) {
            if (e instanceof CloudError && e.kind === "call") return [e.summary];
            throw e;
          }
        });
      } catch (e) {
        // (Offline, no token, busy: they stay, and are sent again as uploads are.)
        for (const d of some) d.sending = false;
        this.#failedWith(e, `deleting in ${this.#who}`);
        if (e instanceof CloudError && e.kind === "busy") again = true;
        else if (!(e instanceof CloudError && (e.kind === "offline" || e.kind === "auth"))) await this.#refused(some.map((d) => [d, e instanceof CloudError ? e.summary : String(e)]));
        break;
      }
      const refused: [Del, string][] = [];
      some.forEach((d, n) => {
        d.sending = false;
        const why = answers[n] ?? null;
        if (why === null || /not_found/.test(why)) {
          // (Deleted, or not there to delete: either way gone, with whatever a folder held.)
          deleted = true;
          if (this.#deletes.get(key(d.path)) === d) this.#deletes.delete(key(d.path));
          if (d.tag === "folder") this.#dropDeletes(d.path, true);
        } else if (/too_many_write_operations/.test(why)) again = true;
        else refused.push([d, why]);
      });
      if (refused.length) await this.#refused(refused);
    }
    if (deleted) { this.#spaceTried = -Infinity; if (this.#space) this.#space.at = -Infinity; }
    if (again) this.#deleteRetryAt = this.#now() + 5000;
    this.#report();
  }

  /**
   * Deletes Dropbox refused (other than as not found, or busy): given up, said as a failed save is, and what Dropbox has
   * there shown again (a folder's contents too, but what else was removed in it, which is still deleted alone).
   */
  async #refused(ds: [Del, string][]): Promise<void> {
    for (const [d, why] of ds) {
      if (this.#deletes.get(key(d.path)) === d) this.#deletes.delete(key(d.path));
      this.#failed.push(`${d.path}: not deleted in ${this.#who} (${why}); it is shown again`);
      this.#o.log(`${d.path} could not be deleted in ${this.#who} (${why}): it is shown again`, 3);
    }
    await this.#mutate(async () => {
      for (const [d] of ds) {
        try {
          const now = await this.#api!.metadata(d.path);
          if (!now) continue;
          this.#apply(now);
          if (now.tag === "folder") for (let page = await this.#api!.listAll(now.path); ; page = await this.#api!.listMore(page.cursor)) {
            this.#applyPage(page.entries);
            if (!page.more) break;
          }
        } catch { this.#synced = 0; }
      }
    }).catch(() => {});
    this.#report();
  }

  /** Bytes fetched since the page asked (-1: not asked), and when it was last told: at most ten times a second. */
  #watched = -1;
  #watchedAt = 0;
  #fetched(n: number): void {
    if (this.#watched < 0) return;
    this.#watched += n;
    if (this.#now() - this.#watchedAt < 100) return;
    this.#watchedAt = this.#now();
    this.#o.post({ op: "fetched", bytes: this.#watched });
  }

  /** Tells the page how many wait (and what failed), when that changes. */
  #report(): void {
    const pending = this.pending, now = this.#now();
    if (pending === 0) this.#bytes = 0;
    else if (now - this.#bytesAt >= BYTES_MS || this.#bytes === 0) {
      let bytes = 0;
      for (const n of this.#queue) if (n.kind === "regular" && n.dirty && !n.gone) bytes += n.size;
      for (const it of this.#sending) bytes += it.data.length - it.sent;
      this.#bytes = bytes;
      this.#bytesAt = now;
    }
    const waiting = pending > 0 && this.state !== "online";
    const held = pending > 0 ? this.#heldWhy : "";
    const kept = pending > 0 && this.#keeping && this.#keptAll;
    const word = `${pending} ${this.#bytes} ${waiting} ${held} ${kept}`;
    if (word === this.#reported) return;
    this.#reported = word;
    this.#o.post({ op: "saving", pending, bytes: this.#bytes, waiting, failed: [], ...(held ? { held } : {}), ...(kept ? { kept } : {}) });
  }

  /** What could not be saved since this was last asked. */
  takeFailures(): string[] { return this.#failed.splice(0); }

  /** Saves everything now; answers how many changes are left unsaved (offline, or no token) when nothing more can be done. */
  flush(): Promise<number> {
    return new Promise((done) => {
      this.#flushes.push(done);
      this.#urgent = true;
      this.#pump();
      this.#flushed();
    });
  }

  /** Answers the page's flushes once nothing waits, or nothing can be saved now. */
  #flushed(): void {
    if (this.#flushes.length === 0) return;
    // (Held, the storage over its limit: nothing more can be done now either.)
    if (this.pending > 0 && this.state === "online" && !this.#heldWhy) return;
    for (const done of this.#flushes.splice(0)) done(this.pending);
    this.#urgent = false;
  }

  /**
   * fsync (fs 0.5.0's `sync`): answers once what was written to `f` before the call is saved, saving it now if it
   * waits (even while it is still open for writing); `io` if it cannot be (offline, no token, refused). With `all`,
   * everything waiting.
   */
  async sync(f: FileNode | null, all: boolean): Promise<FsErrno | null> {
    if (all || !f) return (await this.flush()) > 0 ? "io" : null;
    const want = f.version;
    for (let tries = 0; f.saved < want && f.dirty && !f.gone && !f.lost;) {
      if (f.uploading) { await f.uploading; continue; }
      if (this.state !== "online" || tries++ >= 3) return "io";
      // (A delete waiting at its name, or of a folder holding it, goes first, or it would take this save with it.)
      if (this.#deletes.size) { await this.#deletesFirst(this.pathOf(f)); if (this.#deleteAround(f)) continue; }
      if (f.uploading) continue;
      this.#queue.delete(f);
      await this.#upload(f);
    }
    if (f.lost) { f.lost = false; return "io"; }
    return null;
  }

  /** Waits for whatever of `n` is on its way to Dropbox. */
  async #settle(n: Node): Promise<void> {
    if (n.kind === "regular") { while (n.uploading) await n.uploading; return; }
    for (const c of [...this.#copies]) for (let d: DirNode | null = c.dir; d; d = d.parent) if (d === n) { await c.done; break; }
    for (const c of [...n.children.values()]) await this.#settle(c);
  }

  // --- What the descriptors ask ------------------------------------------------------------------------

  stat(n: Node): FsStat {
    return { kind: n.kind, size: n.kind === "regular" ? BigInt(n.size) : 0n, mtimeNs: nsOf(n.mtimeMs), mode: n.mode, ino: n.ino, dev: this.#dev, nlink: 1,
      ctimeNs: n.ctimeMs === undefined || n.ctimeMs === n.mtimeMs ? undefined : nsOf(n.ctimeMs) };
  }

  /** Where `path` leads from `base`: the directory holding its last name, that name, and what it names (if anything). */
  #walk(base: DirNode, path: string): Result<{ parent: DirNode; name: string; node: Node | undefined }, FsErrno> {
    if (path.startsWith("/")) return err("perm");
    const stack: DirNode[] = [base];
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    for (const [i, part] of parts.entries()) {
      const here = stack[stack.length - 1]!;
      if (part === "..") {
        if (stack.length === 1) return err("perm");
        stack.pop();
        continue;
      }
      const next = here.children.get(key(part));
      if (i === parts.length - 1) return ok({ parent: here, name: next?.name ?? part, node: next });
      if (!next) return err("noent");
      if (next.kind !== "directory") return err("notdir");
      stack.push(next);
    }
    const at = stack[stack.length - 1]!;
    return ok({ parent: at.parent ?? at, name: "", node: at });
  }

  async statAt(base: DirNode, path: string): Promise<Result<FsStat, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    return w.value.node && !w.value.node.gone ? ok(this.stat(w.value.node)) : err("noent");
  }

  async list(d: DirNode): Promise<Result<FsDirEntry[], FsErrno>> {
    const why = await this.#fresh(d);
    if (why) return err(why);
    if (d.gone) return err("noent");
    return ok([...d.children.values()].map((c) => ({ name: c.name, kind: c.kind, ino: c.ino })));
  }

  async open(base: DirNode, path: string, flags: number, mode: number): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    let node = w.value.node;
    const writing = (flags & (F.write | F.truncate | F.append)) !== 0;
    if (!node) {
      if (!(flags & F.create)) return err("noent");
      const no = this.#writable() ?? this.#nameRefused(w.value.name);
      if (no) return err(no);
      const f = this.#file(w.value.name, w.value.parent);
      f.mode = mode & 0o777 || 0o644;
      w.value.parent.children.set(key(f.name), f);
      w.value.parent.mtimeMs = w.value.parent.ctimeMs = this.#now();
      if (this.#deletes.size) this.#reuse(f);
      told(f, K.create);
      node = f;
    } else if ((flags & F.create) && (flags & F.exclusive)) return err("exist");
    if (node.kind === "directory") return writing ? err("isdir") : ok(new CloudDir(this, node));
    if (flags & F.directory) return err("notdir");
    if (writing) {
      const no = this.#writable();
      if (no) return err(no);
      if (flags & F.truncate) {
        if (node.size > 0 || !node.data) { this.#hold(node, new Uint8Array(0)); node.size = 0; }
        this.changed(node);
      } else {
        const failed = await this.load(node);
        if (failed) return err(failed);
      }
      node.writers += 1;
      this.#queue.delete(node);
    }
    node.opens += 1;
    return ok(new CloudFile(this, node, flags));
  }

  #nameRefused(name: string): FsErrno | null {
    if (this.#api?.ignored.has(name.toLowerCase())) return "inval";
    return new TextEncoder().encode(name).length > 255 ? "inval" : null;
  }

  async mkdir(base: DirNode, path: string, mode: number): Promise<Result<void, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    if (w.value.node) return err("exist");
    const no = this.#writable() ?? this.#nameRefused(w.value.name);
    if (no) return err(no);
    const d = this.#dir(w.value.name, w.value.parent, false);
    d.mode = mode & 0o777 || 0o755;
    w.value.parent.children.set(key(d.name), d);
    w.value.parent.mtimeMs = w.value.parent.ctimeMs = this.#now();
    told(d, K.create);
    this.#want(d);
    return ok(undefined);
  }

  async remove(base: DirNode, path: string, directory: boolean): Promise<Result<void, FsErrno>> {
    const why = await this.#fresh(base, path) ?? this.#writable();
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    const n = w.value.node;
    if (!n || n === this.root || w.value.name === "") return err(n ? "busy" : "noent");
    if (directory !== (n.kind === "directory")) return err(directory ? "notdir" : "isdir");
    if (n.kind === "directory" && n.children.size > 0) return err("notempty");
    // (An upload, or the making of a folder, under way ends first: what reached Dropbox is what is deleted.)
    await this.#settle(n);
    if (n.kind === "directory") while (n.making) await n.making;
    if (n.gone) return err("noent");
    // (A copy Dropbox was making in it has put its file there meanwhile.)
    if (n.kind === "directory" && n.children.size > 0) return err("notempty");
    // Gone here at once; in Dropbox behind, with the others (a file or folder never saved there needs nothing).
    const at = this.pathOf(n), rev = n.kind === "regular" ? n.rev : null;
    const remote = n.kind === "regular" ? rev !== null : n.remote;
    this.#detach(n);
    if (remote) this.#queueDelete(at, n.kind === "regular" ? "file" : "folder", rev);
    this.#saveSoon();
    this.#report();
    return ok(undefined);
  }

  async rename(base: DirNode, from: string, to: string): Promise<Result<void, FsErrno>> {
    const why = (await this.#fresh(base, from) ?? await this.#fresh(base, to)) ?? this.#writable();
    if (why) return err(why);
    const a = this.#walk(base, from), b = this.#walk(base, to);
    if (!a.ok) return a;
    if (!b.ok) return b;
    const src = a.value.node, target = b.value.node, dir = b.value.parent, name = b.value.name;
    if (!src || a.value.name === "") return err(src ? "busy" : "noent");
    if (b.value.name === "") return err("busy");
    const no = this.#nameRefused(name);
    if (no) return err(no);
    // (Not into itself.)
    for (let d: DirNode | null = dir; d; d = d.parent) if (d === src) return err("inval");
    if (target === src) {
      if (target.name === b.value.name || name === src.name) return ok(undefined);
    } else if (target) {
      if (src.kind === "directory" && target.kind !== "directory") return err("notdir");
      if (src.kind !== "directory" && target.kind === "directory") return err("isdir");
      if (target.kind === "directory" && target.children.size > 0) return err("notempty");
    }
    await this.#settle(src);
    if (target && target !== src) await this.#settle(target);
    const toPath = `${this.pathOf(dir)}/${name}`;
    // (A delete waiting at either name, above it or below it goes first: a move would carry what it is to delete, or meet it.)
    if (this.#deletes.size) await this.#deletesFirst(this.pathOf(src), toPath);
    const there = target && target !== src ? (target.kind === "regular" ? target.rev !== null : target.remote) : false;
    const here = src.kind === "regular" ? src.rev !== null : src.remote;
    // (The provider refusing changes for now, which are kept here: the rename waits too, as deletes and new files.)
    const kept = here && this.#holding() ? await this.#renameKept(src, there ? target! : null, toPath) : null;
    if (kept && !Array.isArray(kept)) return err(kept);
    try {
      if (kept) { /* kept: renamed here alone, below */ } else if (here) {
        // At Dropbox too: what is in the way first, then the move.
        const moved = await this.#mutate(async () => {
          if (there) await this.#api!.remove(toPath).catch((e: unknown) => { if (!missing(e)) throw e; });
          return this.#api!.move(this.pathOf(src), toPath);
        });
        if (src.kind === "regular") src.rev = moved.rev ?? src.rev;
        // (Revisions within a folder moved are as they were; a look soon after confirms.)
        if (src.kind === "directory") { this.#synced = 0; this.#stale(src); }
      } else if (src.kind === "regular") {
        // Never saved (a lock file, a temporary): renamed here alone. Saved, it replaces what Dropbox has at that name.
        src.rev = target && target !== src && target.kind === "regular" ? target.rev : null;
        if (target?.kind === "regular" && target !== src) { src.hash = target.hash; src.rsize = target.rsize; src.rmtime = target.rmtime; }
      } else if (there) src.remote = true;
    } catch (e) {
      this.#failedWith(e, `renaming ${this.pathOf(src)}`);
      return err(errnoOf(e));
    }
    // And here.
    const cookie = this.#cookie = (this.#cookie + 1) >>> 0 || 1;
    if (target && target !== src) { target.parent!.children.delete(key(target.name)); this.#queue.delete(target); if (target.kind === "regular") this.#letGo(target); gone(target); }
    const oldParent = src.parent!, oldName = src.name;
    oldParent.children.delete(key(oldName));
    src.name = name;
    src.parent = dir;
    dir.children.set(key(name), src);
    oldParent.mtimeMs = dir.mtimeMs = oldParent.ctimeMs = dir.ctimeMs = src.ctimeMs = this.#now();
    tell(oldParent, K.movedFrom, oldName, src.kind === "directory", cookie);
    tell(dir, K.movedTo, name, src.kind === "directory", cookie);
    tell(src, K.moveSelf);
    // (A file waiting to be saved is saved under its new name.)
    if (src.kind === "regular" && src.rev === null && this.#deletes.size) this.#reuse(src);
    if (src.kind === "regular" && src.dirty && src.writers === 0) this.#want(src);
    if (Array.isArray(kept)) for (const n of kept) if (n.kind === "directory" || n.writers === 0) this.#want(n);
    this.#saveSoon();
    this.#report();
    return ok(undefined);
  }

  /**
   * A rename while the provider refuses changes for now (ADR 0102), made here and kept as what it comes to: the old
   * names' deletes (each file on its revision) and the files at the new name, new there (or over what is there, on its
   * revision), so it is sent later as any change is and a change made elsewhere meanwhile is kept beside, never lost.
   * Each file's contents must be here (held, or kept by hash): else `again`, and nothing is changed. The files and
   * folders to be saved at the new name, or why not.
   */
  async #renameKept(src: Node, target: Node | null, toPath: string): Promise<Node[] | FsErrno> {
    const files: FileNode[] = [], dirs: DirNode[] = [];
    const collect = (n: Node) => {
      if (n.kind === "regular") { if (n.rev !== null) files.push(n); return; }
      if (n.remote) dirs.push(n);
      for (const c of n.children.values()) collect(c);
    };
    collect(src);
    for (const f of files) {
      const why = await this.load(f);
      if (why) {
        this.#o.log(`${this.pathOf(src)} cannot be renamed while ${this.#who} refuses changes: ${this.pathOf(f)} is not kept in this browser to save at the new name`, 3);
        return why === "noent" ? "noent" : "again";
      }
    }
    for (const f of files) {
      this.#queueDelete(this.pathOf(f), "file", f.rev);
      Object.assign(f, { rev: null, hash: null, dirty: true, changedAt: -Infinity });
      f.version += 1;
      this.#letGo(f);
    }
    for (const d of dirs) { this.#queueDelete(this.pathOf(d), "folder", null); d.remote = false; }
    if (target?.kind === "regular" && src.kind === "regular") src.rev = target.rev;
    else if (target?.kind === "directory") this.#queueDelete(toPath, "folder", null);
    return [...files, ...dirs.filter((d) => d !== src || d.children.size === 0)];
  }

  /**
   * A copy Dropbox makes (`copy_v2`), for a file it has as it is here and large enough that sending it through the
   * caller would cost more than a request: answered once Dropbox has made it, so the copy has its revision and a
   * failure is the caller's to see. The rest, and any refusal, is `notsup`: the caller copies the bytes itself.
   */
  async copy(base: DirNode, from: string, to: string): Promise<Result<void, FsErrno>> {
    const why = (await this.#fresh(base, from) ?? await this.#fresh(base, to)) ?? this.#writable();
    if (why) return err(why);
    const a = this.#walk(base, from), b = this.#walk(base, to);
    if (!a.ok) return a;
    if (!b.ok) return b;
    const src = a.value.node, dir = b.value.parent, name = b.value.name;
    let target = b.value.node;
    if (!src) return err("noent");
    if (src.kind !== "regular" || this.#holding()) return err("notsup");
    if (target === src) return err("inval");
    if (target?.kind === "directory") return err("isdir");
    const no = this.#nameRefused(name);
    if (no) return err(no);
    // (What Dropbox has must be what is here; and what is at the new name, if anything, an empty file never saved,
    // as a program makes before it copies into it: Dropbox's copy replaces nothing.)
    const usable = (t: FileNode | undefined) => !t || (t.rev === null && t.size === 0 && !t.uploading);
    if (!this.#api?.copy || src.rev === null || src.dirty || src.uploading || src.size <= COPY_SIZE_LEAST || !usable(target) || this.state !== "online") return err("notsup");
    const toPath = `${this.pathOf(dir)}/${name}`;
    // (A delete waiting at the new name, or above it, goes first: the copy would meet what it deletes.)
    if (this.#deletes.size) await this.#deletesFirst(toPath);
    for (let d: DirNode | null = dir; d; d = d.parent) while (d.making) await d.making;
    const rev = src.rev;
    // (Waited for, as an upload is, by a remove or rename of the target or of a folder above it: what Dropbox makes
    // is then where it was asked for, and goes with the folder.)
    let finish!: () => void;
    const copying = { dir, done: new Promise<void>((resolve) => { finish = resolve; }) };
    const held = target?.kind === "regular" ? target : undefined;
    this.#copies.add(copying);
    if (held) held.uploading = copying.done;
    let made: CloudEntry;
    try {
      made = await this.#mutate(() => this.#api!.copy!(this.pathOf(src), toPath));
    } catch (e) {
      this.#o.log(`copying ${this.pathOf(src)} in ${this.#who}: ${e instanceof Error ? e.message : String(e)}`, 4);
      return err("notsup");
    } finally {
      this.#copies.delete(copying);
      this.#copiedAt = this.#now();
      if (held && held.uploading === copying.done) held.uploading = null;
      finish();
    }
    // Here, as Dropbox made it: at the name as it is now (an empty file made there meanwhile filled, as asked).
    const now = this.#walk(base, to);
    target = now.ok ? now.value.node : undefined;
    if (target?.kind === "directory" || (target && !usable(target))) { this.#synced = 0; return err("io"); }
    const parent = now.ok ? now.value.parent : dir;
    let f = target;
    if (!f) {
      f = this.#file(name, parent, made);
      f.mode = src.mode;
      parent.children.set(key(name), f);
      parent.mtimeMs = parent.ctimeMs = this.#now();
      told(f, K.create);
    }
    this.#queue.delete(f);
    this.#letGo(f);
    f.data = null;
    f.rev = made.rev ?? null;
    f.hash = made.hash ?? null;
    f.size = f.rsize = made.size ?? src.size;
    f.mtimeMs = f.rmtime = made.modified ?? this.#now();
    f.dirty = false;
    f.saved = f.version;
    for (let d: DirNode | null = parent; d; d = d.parent) { d.remote = true; this.#queue.delete(d); }
    told(f, K.modify);
    // (A source changed in Dropbox and not yet heard of was copied as it is there: the copy says so, and a look follows.)
    if (src.rev !== rev || (made.hash && src.hash && made.hash !== src.hash)) this.#synced = 0;
    this.#saveSoon();
    this.#report();
    return ok(undefined);
  }

  async setTime(base: DirNode, path: string, mtimeNs: bigint): Promise<Result<void, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    if (!w.value.node) return err("noent");
    // (Kept here; Dropbox takes a file's time when it is next saved.)
    w.value.node.mtimeMs = Number(mtimeNs / 1_000_000n);
    w.value.node.ctimeMs = this.#now();
    told(w.value.node, K.attrib);
    return ok(undefined);
  }

  async setMode(base: DirNode, path: string, mode: number): Promise<Result<void, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    if (!w.value.node) return err("noent");
    // (Dropbox keeps no modes: this lasts for the session.)
    w.value.node.mode = mode & 0o7777;
    w.value.node.ctimeMs = this.#now();
    told(w.value.node, K.attrib);
    return ok(undefined);
  }

  async watch(base: DirNode, path: string, kinds: number): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const why = await this.#fresh(base, path);
    if (why) return err(why);
    const w = this.#walk(base, path);
    if (!w.ok) return w;
    return w.value.node ? ok(new CloudWatch(w.value.node, kinds)) : err("noent");
  }

  /** Asks Dropbox for the space (one question at a time); what it says is kept, a failure leaves the last figures. */
  #askSpace(): Promise<void> {
    return this.#spacing ??= (async () => {
      this.#spaceTried = this.#now();
      try {
        if (await this.#start() || this.state !== "online" || !this.#api) return;
        this.#space = { at: this.#now(), ...await this.#api.space() };
      } catch (e) {
        if (!(e instanceof CloudError && (e.kind === "offline" || e.kind === "auth"))) this.#o.log(`the space in ${this.#who}: ${e instanceof Error ? e.message : String(e)}`, 4);
      }
    })().finally(() => { this.#spacing = null; });
  }

  /**
   * Dropbox's figures (`users/get_space_usage`): the first call waits for the first answer (SPACE_WAIT_MS at most); after
   * that the figures kept are given at once, and asked for again behind when they are older than SPACE_FRESH_MS. Offline,
   * or without a token, the last figures; none known, a size of 0, which `df` and the Filer's Free space show as unknown.
   */
  async statFs(): Promise<Result<FsFsStat, FsErrno>> {
    const can = this.state === "online" && !this.#closed && this.#endpoints !== null;
    if (can && this.#now() - this.#spaceTried >= SPACE_FRESH_MS && (!this.#space || this.#now() - this.#space.at >= SPACE_FRESH_MS)) void this.#askSpace();
    const asked = this.#spacing;
    if (!this.#space && asked) {
      // (Never longer than that first question: any call meanwhile waits for the same answer.)
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([asked, new Promise<void>((done) => { timer = setTimeout(done, SPACE_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const block = 4096, s = this.#space;
    const blocks = s ? BigInt(Math.floor(s.total / block)) : 0n, free = s ? BigInt(Math.floor(s.free / block)) : 0n;
    return ok({ fsType: "cloudfs", label: this.#kind, dev: this.#dev, blockSize: block, blocks, free: free > blocks ? blocks : free, available: free > blocks ? blocks : free, files: 0n, filesFree: 0n, nameMax: 255, readOnly: this.state !== "online" });
  }
}

/** A directory of /home. */
export class CloudDir implements FsDescriptorImpl {
  readonly tree: CloudTree;
  readonly node: DirNode;
  constructor(tree: CloudTree, node: DirNode) { this.tree = tree; this.node = node; }
  openAt(path: string, flags: number, mode: number) { return this.tree.open(this.node, path, flags, mode); }
  statAt(path: string) { return this.tree.statAt(this.node, path); }
  stat() { return this.tree.statAt(this.node, ""); }
  readDir() { return this.tree.list(this.node); }
  createDirAt(path: string, mode: number) { return this.tree.mkdir(this.node, path, mode); }
  unlinkAt(path: string) { return this.tree.remove(this.node, path, false); }
  removeDirAt(path: string) { return this.tree.remove(this.node, path, true); }
  renameAt(from: string, to: string) { return this.tree.rename(this.node, from, to); }
  copyAt(from: string, to: string) { return this.tree.copy(this.node, from, to); }
  setTimeAt(path: string, mtimeNs: bigint) { return this.tree.setTime(this.node, path, mtimeNs); }
  setModeAt(path: string, mode: number) { return this.tree.setMode(this.node, path, mode); }
  watchAt(path: string, kinds: number) { return this.tree.watch(this.node, path, kinds); }
  statFs() { return this.tree.statFs(); }
  async sync(all: boolean): Promise<Result<void, FsErrno>> { const why = all ? await this.tree.sync(null, true) : null; return why ? err(why) : ok(undefined); }
  read() { return err<FsErrno>("isdir"); }
  write() { return err<FsErrno>("isdir"); }
  seek() { return err<FsErrno>("isdir"); }
  setSize() { return err<FsErrno>("isdir"); }
  waitReadable() { return ok(true); }
  getTerminal() { return err<FsErrno>("notty"); }
  setTerminal() { return err<FsErrno>("notty"); }
}

/**
 * A Dropbox folder mounted at a path of the user's: a view of the tree at a
 * path within the app folder, found again at every call (the tree's nodes come and go as Dropbox changes, and the tree
 * itself is made afresh when Dropbox is connected again). The same files as /home/<folder>, so the same inodes.
 */
export class CloudPrefixDir implements FsDescriptorImpl {
  readonly tree: () => CloudTree;
  readonly prefix: string;
  constructor(tree: () => CloudTree, prefix: string) { this.tree = tree; this.prefix = prefix; }
  #at(path: string): string { return path === "" || path === "." ? this.prefix : `${this.prefix}/${path}`; }
  #root() { const t = this.tree(); return [t, t.root] as const; }
  openAt(path: string, flags: number, mode: number) { const [t, r] = this.#root(); return t.open(r, this.#at(path), flags, mode); }
  statAt(path: string) { const [t, r] = this.#root(); return t.statAt(r, this.#at(path)); }
  stat() { return this.statAt(""); }
  async readDir(): Promise<Result<FsDirEntry[], FsErrno>> {
    const [t, r] = this.#root();
    const dir = await t.open(r, this.prefix, F.read | F.directory, 0);
    return dir.ok ? (dir.value as CloudDir).readDir() : dir;
  }
  createDirAt(path: string, mode: number) { const [t, r] = this.#root(); return t.mkdir(r, this.#at(path), mode); }
  unlinkAt(path: string) { const [t, r] = this.#root(); return t.remove(r, this.#at(path), false); }
  removeDirAt(path: string) { const [t, r] = this.#root(); return t.remove(r, this.#at(path), true); }
  renameAt(from: string, to: string) { const [t, r] = this.#root(); return t.rename(r, this.#at(from), this.#at(to)); }
  copyAt(from: string, to: string) { const [t, r] = this.#root(); return t.copy(r, this.#at(from), this.#at(to)); }
  setTimeAt(path: string, mtimeNs: bigint) { const [t, r] = this.#root(); return t.setTime(r, this.#at(path), mtimeNs); }
  setModeAt(path: string, mode: number) { const [t, r] = this.#root(); return t.setMode(r, this.#at(path), mode); }
  watchAt(path: string, kinds: number) { const [t, r] = this.#root(); return t.watch(r, this.#at(path), kinds); }
  statFs() { return this.tree().statFs(); }
  async sync(all: boolean): Promise<Result<void, FsErrno>> { const why = all ? await this.tree().sync(null, true) : null; return why ? err(why) : ok(undefined); }
  read() { return err<FsErrno>("isdir"); }
  write() { return err<FsErrno>("isdir"); }
  seek() { return err<FsErrno>("isdir"); }
  setSize() { return err<FsErrno>("isdir"); }
  waitReadable() { return ok(true); }
  getTerminal() { return err<FsErrno>("notty"); }
  setTerminal() { return err<FsErrno>("notty"); }
}

/** An open file of /home: its contents are the file's here (every holder sees the others' writes, as on a disc). */
export class CloudFile implements FsDescriptorImpl {
  #pos = 0;
  /** Whether this descriptor has read yet (the tree is told of its first read, for reading ahead). */
  #reading = false;
  readonly tree: CloudTree;
  readonly node: FileNode;
  readonly flags: number;
  /** For a large file read in pieces: the piece last read. */
  #piece: { at: number; bytes: Uint8Array } | null = null;
  constructor(tree: CloudTree, node: FileNode, flags: number) { this.tree = tree; this.node = node; this.flags = flags; }

  async read(len: number): Promise<Result<Uint8Array, FsErrno>> {
    const r = await this.#slice(this.#pos, len);
    if (r.ok) this.#pos += r.value.length;
    return r;
  }

  /** As `read`, from `offset`, leaving the position alone. */
  readAt(offset: bigint, len: number): Promise<Result<Uint8Array, FsErrno>> {
    return this.#slice(Number(offset), len);
  }

  async #slice(pos: number, len: number): Promise<Result<Uint8Array, FsErrno>> {
    if (!(this.flags & F.read)) return err("badf");
    const f = this.node;
    if (!this.#reading) { this.#reading = true; this.tree.noteRead(f); }
    if (pos >= f.size) return ok(new Uint8Array(0));
    if (this.tree.inPieces(f)) {
      const at = Math.floor(pos / RANGE) * RANGE;
      if (this.#piece?.at !== at) {
        const got = await this.tree.range(f, at, Math.min(at + RANGE, f.size));
        if (!got.ok) return got;
        this.#piece = { at, bytes: got.value };
      }
      return ok(this.#piece.bytes.slice(pos - at, pos - at + len));
    }
    const failed = await this.tree.load(f);
    if (failed) return err(failed);
    return ok(f.data!.slice(pos, Math.min(f.size, pos + len)));
  }

  async write(data: Uint8Array): Promise<Result<number, FsErrno>> {
    if (!(this.flags & (F.write | F.append))) return err("badf");
    const f = this.node;
    if (!f.data) { const failed = await this.tree.load(f); if (failed) return err(failed); }
    if (this.flags & F.append) this.#pos = f.size;
    this.#put(data, this.#pos);
    this.#pos += data.length;
    return ok(data.length);
  }

  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  async writeAt(offset: bigint, data: Uint8Array): Promise<Result<number, FsErrno>> {
    if (!(this.flags & (F.write | F.append))) return err("badf");
    const f = this.node;
    if (!f.data) { const failed = await this.tree.load(f); if (failed) return err(failed); }
    this.#put(data, this.flags & F.append ? f.size : Number(offset));
    return ok(data.length);
  }

  #put(data: Uint8Array, pos: number): void {
    const f = this.node;
    const end = pos + data.length;
    if (end > f.data!.length) {
      const grown = new Uint8Array(Math.max(end, Math.min(f.data!.length * 2, end + 64 * 1024 * 1024), 4096));
      grown.set(f.data!.subarray(0, f.size));
      f.data = grown;
    }
    f.data!.set(data, pos);
    f.size = Math.max(f.size, end);
    this.tree.changed(f);
  }

  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.node.size)) + offset;
    if (to < 0n || to > BigInt(Number.MAX_SAFE_INTEGER)) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }

  async setSize(size: bigint): Promise<Result<void, FsErrno>> {
    if (!(this.flags & (F.write | F.append))) return err("inval");
    const f = this.node, n = Number(size);
    if (!f.data) { const failed = await this.tree.load(f); if (failed) return err(failed); }
    if (n > f.data!.length) { const grown = new Uint8Array(n); grown.set(f.data!.subarray(0, f.size)); f.data = grown; }
    else f.data!.fill(0, n, f.size);
    f.size = n;
    this.tree.changed(f);
    return ok(undefined);
  }

  stat() { return ok(this.tree.stat(this.node)); }
  statFs() { return this.tree.statFs(); }
  async sync(all: boolean): Promise<Result<void, FsErrno>> { const why = await this.tree.sync(this.node, all); return why ? err(why) : ok(undefined); }
  setTimeAt(path: string, mtimeNs: bigint): Result<void, FsErrno> {
    if (path !== "") return err("notdir");
    this.node.mtimeMs = Number(mtimeNs / 1_000_000n);
    this.node.ctimeMs = Date.now();
    return ok(undefined);
  }
  setModeAt(path: string, mode: number): Result<void, FsErrno> {
    if (path !== "") return err("notdir");
    this.node.mode = mode & 0o7777;
    this.node.ctimeMs = Date.now();
    return ok(undefined);
  }
  drop(): void {
    this.node.opens -= 1;
    if (this.flags & (F.write | F.append | F.truncate)) this.tree.closedWriter(this.node);
  }
  readDir() { return err<FsErrno>("notdir"); }
  openAt() { return err<FsErrno>("notdir"); }
  statAt() { return err<FsErrno>("notdir"); }
  createDirAt() { return err<FsErrno>("notdir"); }
  unlinkAt() { return err<FsErrno>("notdir"); }
  removeDirAt() { return err<FsErrno>("notdir"); }
  renameAt() { return err<FsErrno>("notdir"); }
  waitReadable() { return ok(true); }
  getTerminal() { return err<FsErrno>("notty"); }
  setTerminal() { return err<FsErrno>("notty"); }
}

/** How the user's storage stands as ossys:fs/cloud says it: nothing connected, being connected, or mounted at /home. */
type Connection = "none" | "connecting" | "mounted";

/** The device of a host folder as /home (HostFS's /host is 6, CloudFS's Dropbox 7). */
const FOLDER_DEV = 8n;
/** The devices of cloud providers' trees connected for further folders only, beside /home's (each tree counts its own inodes). */
const CLOUD_DEVS: Record<string, bigint> = { dropbox: 9n, gdrive: 10n, onedrive: 11n, s3: 12n };
/**
 * The further folders' volumes are numbered from here (a memory volume's device is 15 more, as MemFS's own are: 1016 and
 * up; a host folder's device is the same number, so no two folders share one, nor meet MemFS's own volumes, 16 and up).
 */
const FOLDERS_FROM = 1000n;
/** A memory folder's size when none is given. */
const FOLDER_MEMORY = 256 * 1024 * 1024;
/** The only program that may hand over a bucket's keys (use-keys, test-keys), and what any other is told. */
const CONFIGURE_PROGRAM = "/apps/!Configure/!RunImage.py";
const KEYS_REFUSED = "Only Configure's Storage section may give a bucket's keys.";

export default {
  manifest: {
    // In a worker of its own: the network is its own there, and nothing it waits for holds up the kernel.
    title: "CloudFS", version: "0.13.2", kind: "js", entry: "modules/cloudfs", isolation: "worker",
    // (A process started, and the system's variables, only for an SSH folder's sshfs: looked up when one is first wanted.)
    exports: ["ossys:fs/cloud@0.5.0"], imports: ["ossys:fs/fileswitch@0.3"], optional: ["ossys:desktop/wimp@0.19", "ossys:kernel/process@0.2", "ossys:system/env@1"],
  },
  async init(ctx) {
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    // The page's end (absent in a test that gives none, and wherever there is no page: then nothing connects).
    const port = (ctx.host as HostServices & { cloud?: CloudFilesPort }).cloud ?? null;
    const net = ctx.host.net;
    // (The browser's storage is opened at the first use, not at boot.)
    let opened: Promise<CloudCache | null> | null = null;
    const kept = () => (opened ??= opfsCache());
    const cache: CloudCache = {
      loadTree: async (a) => (await kept())?.loadTree(a) ?? null,
      saveTree: async (a, t) => { await (await kept())?.saveTree(a, t); },
      get: async (a, h) => (await kept())?.get(a, h) ?? null,
      put: async (a, h, d) => { await (await kept())?.put(a, h, d); },
      keep: async (a, hs) => { await (await kept())?.keep(a, hs); },
      forget: async (a) => { await (await kept())?.forget(a); },
      loadWaiting: async (a) => (await kept())?.loadWaiting?.(a) ?? null,
      getWaiting: async (a, n) => (await kept())?.getWaiting?.(a, n) ?? null,
      putWaiting: async (a, n, d) => { const c = await kept(); if (!c?.putWaiting) throw new Error("this browser has no private storage"); await c.putWaiting(a, n, d); },
      saveWaiting: async (a, w) => { const c = await kept(); if (!c?.saveWaiting) throw new Error("this browser has no private storage"); await c.saveWaiting(a, w); },
    };
    const nameOf = (kind: string) => STORAGE_KINDS.find((k) => k.id === kind)?.name ?? kind;
    /**
     * Whether a call comes from Configure (`/apps/!Configure/!RunImage.py`, of the read-only image, run by Python), or from
     * a module: the only callers that may hand over a bucket's keys. By the program the kernel found the process running
     * (caller.program, ADR 0115: Configure is granted the tunnel, so it has one), never by its arguments, which it chose;
     * a confined process never has one.
     */
    const fromConfigure = (caller: Caller): boolean => caller.kind !== "process" || caller.program === CONFIGURE_PROGRAM;
    /** Origins a bucket's endpoint may not be: this site's own (its sandbox's is refused by the page, which knows it). */
    const ownOrigins = () => { const o = (globalThis as { location?: { origin?: string } }).location?.origin; return o && o !== "null" ? [o] : []; };
    /**
     * A provider's tree: /home's (the provider named by the page's first token), or, given `kind`, one connected for
     * further folders only (another, or nothing, holds /home), with a device of its own.
     */
    const made = (kind?: string): CloudTree => {
      const t: CloudTree = new CloudTree({
        fetch: (url, init) => net ? net.fetch(url, init) : fetch(url, init),
        // (What the tree tells the page, naming its provider: what failed to be saved goes with it, for the page to say;
        // and the desktop hears how /home stands.)
        post: (m) => {
          port?.post(m.op === "saving" ? { ...m, failed: t.takeFailures(), provider: t.kind } : m.op === "token-please" || m.op === "state" ? { ...m, provider: t.kind } : m);
          if (m.op === "saving" || m.op === "state") publish();
        },
        cache,
        log: (message, level) => ctx.log(message, level),
        keeps: (p) => keepsWaiting(keepText, p),
        ...(kind ? { provider: kind, dev: CLOUD_DEVS[kind] ?? 12n, what: `the ${nameOf(kind)} folders` } : {}),
      });
      return t;
    };
    /** KEEP_WAITING_OPTION's text, as the page last handed it. */
    let keepText = "";
    let tree = made();
    let connection: Connection = "none";
    /** The provider connected, being connected, or refusing (one whose token or permission has lapsed): "" when none. */
    let provider = "";
    let suggested = "", ready: string[] = [], guest = false, refused = false, unsaved = false, account = "", hellos = 0;
    /** A host folder as /home: its tree (HostFS's, rooted at the folder), while one is connected. */
    let folder: HostTree | null = null;
    let registering: Promise<void> = Promise.resolve();
    const register = async () => {
      const offered = await fileswitch.registerAsync("cloudfs", new CloudDir(tree, tree.root) as never);
      if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    };
    await register();

    /**
     * The cloud providers connected for further folders only (another, or nothing, holds /home): each its own tree, made
     * when a folder of it is first wanted, never at boot. How each stands: being connected; connected (a token, or the
     * copy kept here offline); or to be connected by the user (`connect`, with why). Each is asked once a session to
     * connect again by what this browser remembers, with no window.
     */
    const others = new Map<string, CloudTree>();
    const linked = new Map<string, { state: "connecting" | "connected" | "connect"; why: string }>();
    const resumed = new Set<string>();

    const offers = () => homeOffers({ guest, suggested, ready });
    const foldersOffered = () => folderOffers({ guest, ready });
    /** While /home is being handed from the memory volume to the provider's filing system (`mountHome`). */
    let swapping = false;
    // (Still "connecting" until /home is the provider's: whoever hears "online" uses /home at once, as the Filer does for
    // /home/!Boot, and what it wrote in the memory volume then would be lost with it, and what the provider holds not read.)
    const state = () => guest ? "guest" : offers().length <= 1 ? "unavailable" : connection === "connecting" || swapping ? "connecting"
      : connection === "mounted" ? (isCloudKind(provider) ? tree.state : "online") : refused ? "reconnect" : "none";
    const pending = () => (isCloudKind(provider) && connection === "mounted" ? tree.pending : 0);
    // How /home stands, for whoever shows it (Configure's Storage section, the Storage applet, the Filer for /home/!Boot):
    // two read-only options of the Wimp's, never stored, its watchers told when they change.
    let wimp: Promise<DesktopWimp | null> | null = null;
    const said = new Map<string, string>();
    const tell = (name: string, value: string) => {
      if (said.get(name) === value) return;
      said.set(name, value);
      wimp ??= (ctx.lookup("ossys:desktop/wimp@0.19") as Promise<DesktopWimp>).catch(() => null);
      void wimp.then((w) => w?.setOptionAsync(name, value)).catch(() => {});
    };
    function publish(): void {
      tell(HOME_OFFERS_OPTION, [...offers(), ...foldersOffered().map((k) => `+${k}`)].join(" "));
      tell(HOME_OPTION, `${provider || "memory"} ${state()} ${pending()}`);
    }

    /** Connected: the provider's filing system takes /home, and what the memory volume held there is kept at /home/.unsaved. */
    const mountHome = async (fs: string, what: string) => {
      connection = "mounted";
      swapping = true;
      try {
        await registering;
        let held = false;
        const root = await fileswitch.rootAsync();
        if (root.ok) {
          const home = await root.value.openAtAsync("home", F.read | F.directory, 0);
          if (home.ok) { const list = await home.value.readDirAsync(); held = list.ok && list.value.length > 0; await home.value.dropAsync(); }
          await root.value.dropAsync();
        }
        await fileswitch.unmountAsync("/home");
        await fileswitch.mountAsync("/home", fs, false);
        if (held) unsaved = (await fileswitch.mountAsync("/home/.unsaved", "ramfs", false)).ok;
      } finally { swapping = false; }
      ctx.log(`/home is ${what}${unsaved ? " (what was in /home before is at /home/.unsaved, not saved)" : ""}`);
      publish();
      void settle(true);
    };
    const mounting = (fs: string, what: string) => void mountHome(fs, what).catch((e: unknown) => { ctx.log(`/home could not be mounted: ${String(e)}`, 3); publish(); });
    /** The memory volume at /home again, with what it held. */
    const unmountHome = async (why: string) => {
      if (unsaved) await fileswitch.unmountAsync("/home/.unsaved");
      await fileswitch.unmountAsync("/home");
      await fileswitch.mountAsync("/home", "ramfs", false);
      ctx.log(`/home is the memory volume again: ${why}`);
      void settle(true);
    };
    /**
     * /home taken by a provider already connected for further folders: its tree becomes /home's (the same files, kept
     * and listed once), and the tree made for /home, never used, goes.
     */
    const adopt = (kind: string): void => {
      const t = others.get(kind);
      if (!t) return;
      others.delete(kind);
      linked.delete(kind);
      tree.close();
      tree = t;
      registering = register().catch((e: unknown) => ctx.log(`/home could not be ${nameOf(kind)}'s: ${String(e)}`, 3));
    };

    /** A host folder (read and write) as /home: HostFS's tree, rooted at it, mounted as Dropbox is. */
    const useFolder = async (handle: unknown, name: string) => {
      if (folder) await fileswitch.unregisterAsync("homefolder");
      folder = new HostTree(() => {}, { dev: FOLDER_DEV, floor: 1, label: name });
      folder.receive({ op: "connect", name: "home", handle, writable: true, allowed: true });
      const offered = await fileswitch.registerAsync("homefolder", new HostDir(folder, ["home"]) as never);
      if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
      provider = "folder";
      account = name;
      refused = false;
      if (connection !== "mounted") await mountHome("homefolder", `the host folder '${name}'`);
      else publish();
    };

    // --- The further folders ---------------------------------------------------------------------------------
    //
    // The page hands over the whole list (Configure ▸ Storage keeps it as the option storage.folders); each that can
    // be is a filing system of its own, mounted at its path: a memory volume, a host folder (HostFS's tree, rooted at
    // its handle), or a cloud provider's folder (a view of that provider's tree: /home's when it holds /home, else one
    // of its own, connected for the folders). What cannot be is said in system.folders, and mounted once it can
    // (allowed again, its provider connected). Those under /home are mounted again whenever /home changes provider,
    // after it: FileSwitch hands a path under one to that folder's filing system, whatever /home's is.
    interface Mounted { key: string; fs: string }
    let wanted: HandedFolder[] = [];
    const mounted = new Map<string, Mounted>();
    let folderCount = 0n;
    /** The memory folders' volumes, by path, kept while a folder is listed: one disconnected and connected again has its files still. */
    const volumes = new Map<string, { source: string; volume: MemFs }>();
    let settling: Promise<void> = Promise.resolve();
    /** A folder of a cloud provider's is mounted while it holds /home (a view of the same tree). */
    const cloudHome = (kind: string) => provider === kind && connection === "mounted";
    /** The tree a cloud provider's folders are a view of, while it can be used: /home's, or its own; null while neither. */
    const usable = (kind: string): CloudTree | null => cloudHome(kind) ? tree : linked.get(kind)?.state === "connected" ? others.get(kind) ?? null : null;
    /** What a folder's mount depends on: when it changes, the folder is mounted afresh. */
    const keyOf = (f: HandedFolder) => [f.kind, f.source, f.writable ? "rw" : "ro", isCloudKind(f.kind) ? usable(f.kind) !== null : f.kind === "folder" ? f.handle !== undefined && f.allowed : ""].join("\t");
    /** Why a folder may not be at `path` here, beyond how it is written: what the system has there. */
    const placeProblem = async (path: string, mounts: { path: string }[]): Promise<string> => {
      const ours = (p: string) => [...mounted.keys()].some((m) => p === m || p.startsWith(`${m}/`));
      if (mounts.some((m) => m.path === path) && !mounted.has(path)) return `something is already mounted at ${path}`;
      const root = await fileswitch.rootAsync();
      if (!root.ok) return "";
      try {
        const parts = path.split("/").filter(Boolean);
        const top = `/${parts[0]}`;
        if (parts[0] !== "home" && !ours(top) && !mounted.has(path)) {
          // A name the system has at the top (the image's, or a filing system's): not the user's to cover.
          const st = await root.value.statAtAsync(parts[0]!);
          if (st.ok && st.value.dev !== 1n) return `${top} is the system's`;
          if (mounts.some((m) => (m.path === top || m.path.startsWith(`${top}/`)) && !ours(m.path))) return `${top} is the system's`;
        }
        const here = await root.value.statAtAsync(parts.join("/"));
        if (here.ok && here.value.kind !== "directory") return `${path} is a file`;
      } finally { await root.value.dropAsync().catch(() => {}); }
      return "";
    };
    // An SSH folder is served by sshfs, a program started here for it (`sshfs -f`, which prints the mount point once
    // ServedFS has mounted the tree there, and says on standard error why it could not), and ended (SIGTERM) when the
    // folder is disconnected, removed or changed: the mount goes with it. Its standard input is a pipe whose other end
    // is held here: if this module ends, or its worker dies, the end closes and sshfs ends too. One that could not
    // connect waits for Connect (connect-folders("ssh")), saying why. One whose connection ended is connected again by
    // itself, after 2, 5, 15 and 30 seconds and then each minute, until it is, or a try fails for a reason another would
    // not mend (a password refused or not given, the server's key, the directory), or the folder is disconnected,
    // removed or changed; Connect tries at once. A password cancelled is said by ssh-askpass on standard error.
    interface Sshfs {
      key: string; child: KernelChild | null; holder: FsDescriptor | null; state: "connecting" | "mounted" | "connect" | "reconnecting"; why: string; ended: Promise<void>;
      /** 0 for a first connect; while connecting again, how many tries this is, and why the last ended. */
      tries: number; before: string; timer?: ReturnType<typeof setTimeout>; due?: boolean; cancelled?: boolean;
    }
    const RETRY_SECONDS = [2, 5, 15, 30, 60];
    /** Why a try failed, when another would fail the same way. */
    const LASTING = /no password given|Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION|No such file or directory|Not a directory|cannot be started|is mounted already|cannot mount at|not a path/i;
    const sshfs = new Map<string, Sshfs>();
    /** Folders found with something mounted at their path when first wanted, and how often: an sshfs of a CloudFS before this one may be going. */
    const waitedFor = new Map<string, number>();
    let starter: Promise<{ procs: KernelProcess; vars?: SystemEnv } | null> | null = null;
    const startable = () => (starter ??= (async () => {
      try {
        const procs = await ctx.lookup("ossys:kernel/process@0.2");
        const vars = await ctx.lookup("ossys:system/env@1").catch(() => undefined);
        return { procs, ...(vars ? { vars } : {}) };
      } catch { starter = null; return null; }
    })());
    /** Lines of a program's output as they come, to `line`; done at its end. */
    const lines = async (from: FsDescriptor, line: (text: string) => void) => {
      const dec = new TextDecoder();
      let held = "";
      for (;;) {
        const r = await from.readAsync(4096).catch(() => null);
        if (!r?.ok || r.value.length === 0) break;
        held += dec.decode(r.value, { stream: true });
        for (let nl; (nl = held.indexOf("\n")) >= 0;) { line(held.slice(0, nl)); held = held.slice(nl + 1); }
      }
      if (held) line(held);
      await from.dropAsync().catch(() => {});
    };
    /** sshfs started for a folder: afresh, or (`prev`) to connect again one whose connection ended. */
    const startSsh = async (f: HandedFolder, src: { target: string; port: string; dir: string }, prev?: Sshfs): Promise<Sshfs> => {
      const r: Sshfs = { key: keyOf(f), child: null, holder: null, state: "connecting", why: "", ended: Promise.resolve(), tries: prev ? prev.tries + 1 : 0, before: prev?.why ?? "" };
      sshfs.set(f.path, r);
      const failed = (why: string) => {
        Object.assign(r, { state: "connect", why });
        return r;
      };
      const sys = await startable();
      if (!sys) return failed("programs cannot be started here");
      const [inR, inW] = await sys.procs.pipeAsync();
      const [outR, outW] = await sys.procs.pipeAsync();
      const [errR, errW] = await sys.procs.pipeAsync();
      const argv = ["/bin/sshfs", "-f", ...(src.port ? ["-p", src.port] : []), ...(f.writable ? [] : ["-o", "ro"]), `${src.target}:${src.dir}`, f.path];
      const child = await launch({ fs: fileswitch, ...sys }, argv, "/", [inR, outW, errW], [], [["SSHFS_STORAGE", prev ? "reconnect" : "connect"]]);
      if (typeof child === "string") {
        for (const d of [inW, outR, errR]) await d.dropAsync().catch(() => {});
        return failed(child);
      }
      [r.child, r.holder] = [child, inW];
      const current = () => sshfs.get(f.path) === r;
      void lines(outR, (text) => { if (text === f.path && current()) { r.state = "mounted"; r.why = ""; r.tries = 0; void settle(); } });
      // (Why it could not: ssh's own word where it said one, as "Connection refused", else sshfs's; ssh's warnings are passed over.)
      let said = false;
      const told = lines(errR, (text) => {
        const t = text.trim(), own = t.startsWith("sshfs: ");
        if (!t || t.startsWith("Warning: ")) return;
        ctx.log(`${f.path}: ${t}`, 4);
        if (t === "ssh-askpass: no password given") r.cancelled = true;
        else if (!own) { r.why = t; said = true; } else if (!said) r.why = t.slice(7);
      });
      r.ended = child.waitAsync().then(async (status) => {
        await child.dropAsync().catch(() => {});
        r.child = null;
        if (r.holder) { await r.holder.dropAsync().catch(() => {}); r.holder = null; }
        // (What it said last is heard before it is judged: a password cancelled.)
        await Promise.race([told, new Promise((done) => setTimeout(done, 1000))]);
        if (!current()) return;
        const was = r.state;
        if (!r.why || was === "mounted") r.why = was === "mounted" ? "the connection ended" : `sshfs ended (status ${status.code})`;
        if (r.cancelled) r.why = "no password given";
        r.state = "connect";
        // (Connected again by itself only once it had been mounted, and not for a reason another try would not mend.)
        if ((was === "mounted" || r.tries > 0) && !LASTING.test(r.why)) {
          r.state = "reconnecting";
          const wait = RETRY_SECONDS[Math.min(r.tries, RETRY_SECONDS.length - 1)]! * 1000;
          ctx.log(`${f.path}: ${r.why}: connecting again in ${wait / 1000} s`);
          r.timer = setTimeout(() => { r.timer = undefined; if (current()) { r.due = true; void settle(); } }, wait);
        }
        void settle();
      }, () => { r.child = null; });
      return r;
    };
    const stopSsh = async (path: string) => {
      const r = sshfs.get(path);
      if (!r) return;
      sshfs.delete(path);
      waitedFor.delete(path);
      if (r.timer) clearTimeout(r.timer);
      if (r.child) {
        await r.child.killAsync(15).catch(() => {});
        await Promise.race([r.ended, new Promise((done) => setTimeout(done, 3000))]);
      }
      if (r.holder) { await r.holder.dropAsync().catch(() => {}); r.holder = null; }
    };
    /** How an SSH folder stands, sshfs started for it if it is to be. */
    const sshState = async (f: HandedFolder, mounts: { path: string }[]): Promise<[string, string]> => {
      let r = sshfs.get(f.path);
      if (r && r.key !== keyOf(f)) { await stopSsh(f.path); r = undefined; }
      if (!r || r.due) {
        const src = parseSshSource(f.source);
        if (!src) return ["refused", "a server as [user@]host:port:directory, please"];
        const why = await placeProblem(f.path, mounts);
        if (why.startsWith("something is already mounted")) {
          // (The sshfs that was there is going: a CloudFS before this one, ended, whose end of the pipe has closed, or
          // this folder's own whose connection ended. Its mount goes a moment later: looked at again for a few seconds
          // before the place is refused.)
          const n = (waitedFor.get(f.path) ?? 0) + 1;
          waitedFor.set(f.path, n);
          if (n <= 5) { setTimeout(() => void settle(), 1000); return r ? ["reconnecting", r.why] : ["connecting", ""]; }
        }
        waitedFor.delete(f.path);
        if (why) return ["refused", why];
        r = await startSsh(f, src, r);
      }
      if (r.state === "connecting" && r.tries > 0) return ["reconnecting", r.why || r.before];
      return [r.state, r.state === "connect" || r.state === "reconnecting" ? r.why || "it could not connect" : ""];
    };

    const unmountFolder = async (path: string) => {
      const m = mounted.get(path);
      if (!m) return;
      mounted.delete(path);
      await fileswitch.unmountAsync(path).catch(() => {});
      await fileswitch.unregisterAsync(m.fs).catch(() => {});
    };
    const within = (f: HandedFolder) => f.source.split("/").filter((p) => p && p !== "." && p !== "..").join("/");
    const mountFolder = async (f: HandedFolder): Promise<string> => {
      const n = ++folderCount, fs = `folder-${n}`, number = FOLDERS_FROM + n;
      let root: FsDescriptorImpl;
      if (f.kind === "memory") {
        let size = FOLDER_MEMORY;
        try { if (f.source) size = parseSize(f.source, f.source); } catch { return "a size such as 256m or 1g, please"; }
        const was = volumes.get(f.path);
        const volume = was?.source === f.source ? was.volume : new MemFs(fs, size, number);
        volumes.set(f.path, { source: f.source, volume });
        root = new MemDescriptor(volume, volume.root, F.read | F.directory);
      } else if (f.kind === "folder") {
        const host = new HostTree(() => {}, { dev: 15n + number, floor: 1, label: f.name || "host" });
        host.receive({ op: "connect", name: "f", handle: f.handle, writable: f.writable, allowed: true });
        root = new HostDir(host, ["f"]);
      } else {
        const inside = within(f), t = usable(f.kind);
        if (!inside) return `the ${nameOf(f.kind)} folder's name, please`;
        if (!t) return `${nameOf(f.kind)} is not connected`;
        // (Made in the provider if it is not there yet.)
        const made = await t.mkdir(t.root, inside, 0o755);
        if (!made.ok && made.error !== "exist") return `the ${nameOf(f.kind)} folder could not be made (${made.error})`;
        const kind = f.kind;
        root = new CloudPrefixDir(() => usable(kind) ?? t, inside);
      }
      const offered = await fileswitch.registerAsync(fs, root as never);
      if (!offered.ok) return `FileSwitch refused it (${offered.error})`;
      const at = await fileswitch.mountAsync(f.path, fs, !f.writable);
      if (!at.ok) { await fileswitch.unregisterAsync(fs).catch(() => {}); return at.error === "busy" ? `something is already mounted at ${f.path}` : `it could not be mounted (${at.error})`; }
      mounted.set(f.path, { key: keyOf(f), fs });
      ctx.log(`${f.path} is ${f.kind === "memory" ? "a memory volume" : f.kind === "folder" ? `the host folder '${f.name}'` : `the ${nameOf(f.kind)} folder /${within(f)}`}${f.writable ? "" : " (read-only)"}`);
      return "";
    };
    /** How a cloud provider's folders stand while they cannot be mounted; asks the page to connect it again by what this browser remembers, once. */
    const cloudWaits = (kind: string): [string, string] => {
      if (provider === kind && connection === "connecting") return ["connecting", ""];
      if (!foldersOffered().includes(kind)) return ["refused", `this OSSys is not set up for ${nameOf(kind)}`];
      const l = linked.get(kind);
      if (!l && !resumed.has(kind) && port) {
        resumed.add(kind);
        linked.set(kind, { state: "connecting", why: "" });
        port.post({ op: "connect", provider: kind, remembered: true, folders: true });
        return ["connecting", ""];
      }
      return !l ? ["connect", `${nameOf(kind)} is not connected`] : l.state === "connecting" ? ["connecting", ""] : ["connect", l.why || `${nameOf(kind)} is not connected`];
    };
    /**
     * A provider connected for further folders only that no folder names any more: what waits is saved (a few seconds
     * at most), and this browser forgets it (its files kept here, and the page its tokens). With `keep`, its folders are
     * all disconnected but still listed: nothing more is asked of it, and what this browser remembers stays, so that
     * connecting one again needs no page of the provider's. (Not while something could not be saved: that would be lost.)
     */
    const letGo = async (kind: string, keep = false) => {
      const t = others.get(kind);
      if (keep) {
        if (t) {
          await Promise.race([t.flush(), new Promise((done) => setTimeout(done, 10_000))]);
          if (t.pending > 0) return;
          t.close();
        }
        others.delete(kind);
        linked.delete(kind);
        resumed.delete(kind);
        return;
      }
      others.delete(kind);
      linked.delete(kind);
      if (t) {
        await Promise.race([t.flush(), new Promise((done) => setTimeout(done, 10_000))]);
        await t.forget();
      }
      port?.post({ op: "disconnect", provider: kind });
      ctx.log(`${nameOf(kind)} was disconnected: no folder names it`);
    };
    /** Mounts what is wanted and can be, unmounts the rest, and says how each stands. `home`: /home changed provider. */
    const settle = (home = false) => (settling = settling.then(async () => {
      const paths = new Set(wanted.map((f) => f.path));
      for (const [path, m] of [...mounted]) {
        const f = wanted.find((w) => w.path === path);
        if (!paths.has(path) || !f || f.off || keyOf(f) !== m.key || (home && path.startsWith("/home/"))) await unmountFolder(path);
      }
      for (const [path] of [...volumes]) if (wanted.find((f) => f.path === path)?.kind !== "memory") volumes.delete(path);
      for (const [path] of [...sshfs]) { const f = wanted.find((w) => w.path === path); if (!f || f.off || f.kind !== "ssh") await stopSsh(path); }
      const mounts = await fileswitch.mountsAsync().catch(() => []);
      const states: string[] = [];
      // (Shallower first: a folder inside another is mounted after it.)
      for (const f of [...wanted].sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
        let state = "mounted", why = folderPathProblem(f.path);
        if (why) state = "refused";
        else if (f.off) state = "disconnected";
        else if (f.kind === "ssh") [state, why] = await sshState(f, mounts);
        else if (!mounted.has(f.path)) {
          if (f.kind === "folder" && f.handle === undefined) [state, why] = ["missing", "this browser does not have it"];
          else if (f.kind === "folder" && !f.allowed) [state, why] = ["allow", "the browser wants it allowed again"];
          else if (isCloudKind(f.kind) && !usable(f.kind)) [state, why] = cloudWaits(f.kind);
          else {
            why = await placeProblem(f.path, mounts) || await mountFolder(f).catch((e: unknown) => String(e));
            if (why) state = "refused";
          }
        }
        if (state === "refused") ctx.log(`${f.path} was not mounted: ${why}`, 4);
        states.push([f.path, state, why].join("\t"));
      }
      tell(FOLDERS_STATE_OPTION, states.join("\n"));
      for (const kind of [...linked.keys()]) {
        const named = wanted.filter((f) => f.kind === kind);
        if (named.every((f) => f.off) && linked.get(kind)?.state !== "connecting") await letGo(kind, named.length > 0);
      }
    }).catch((e: unknown) => ctx.log(`the folders: ${String(e)}`, 3)));

    /** A token, or its absence, for a provider connected for further folders only. */
    const forFolders = (m: Extract<ToCloudFs, { op: "token" | "no-token" }>) => {
      const kind = m.provider ?? "dropbox";
      // (The provider holds /home meanwhile: its tree takes it.)
      if (provider === kind && connection !== "none") { tree.receive(m); return; }
      let t = others.get(kind);
      if (m.op === "token" || (m.why === "offline" && m.account)) {
        if (!t) others.set(kind, t = made(kind));
        t.receive(m);
        linked.set(kind, { state: "connected", why: "" });
      } else {
        t?.receive(m);
        linked.set(kind, { state: "connect", why: m.why === "reconnect" ? `${nameOf(kind)} wants connecting again` : `${nameOf(kind)} is not connected` });
      }
      void settle();
    };

    if (port) port.onMessage = (m) => {
      if (m.op === "folders") {
        wanted = m.list;
        void settle();
        return;
      }
      if (m.op === "hello") {
        const was = foldersOffered().join(" ");
        suggested = m.suggested;
        ready = m.ready;
        guest = m.guest;
        // The first: connected again by what this browser remembers, if anything (no window opens: the page asks first
        // where the browser wants a folder allowed again). Never on boot's path: CloudFS is loaded after the first screen.
        if (hellos++ === 0 && !guest && offers().length > 1 && connection === "none") {
          connection = "connecting";
          port.post({ op: "connect", provider: "", remembered: true });
        }
        publish();
        if (foldersOffered().join(" ") !== was) void settle();
        return;
      }
      if (m.op === "folder") {
        if (connection !== "mounted") connection = "connecting";
        void useFolder(m.handle, m.name).catch((e: unknown) => { connection = "none"; ctx.log(`/home could not be the host folder '${m.name}': ${String(e)}`, 3); publish(); });
        return;
      }
      if ((m.op === "token" || m.op === "no-token") && m.folders) return forFolders(m);
      if (m.op === "token") {
        refused = false;
        provider = m.provider ?? "dropbox";
        account = m.name;
        if (connection !== "mounted") adopt(provider);
        tree.receive(m);
        if (connection !== "mounted") mounting("cloudfs", STORAGE_KINDS.find((k) => k.id === provider)?.where ?? provider);
        publish();
        return;
      }
      // (Offline, with a connection this browser remembers: /home is the copy kept here, read-only.)
      if (m.op === "no-token" && m.why === "offline" && m.account && connection === "connecting" && isCloudKind(m.provider ?? "dropbox")) {
        provider = m.provider ?? "dropbox";
        adopt(provider);
        tree.receive(m);
        mounting("cloudfs", `${STORAGE_KINDS.find((k) => k.id === provider)?.where ?? provider}, as kept in this browser (offline)`);
        return;
      }
      if (m.op === "no-token" && connection !== "mounted") {
        connection = "none";
        refused = m.why === "reconnect";
        provider = refused ? m.provider ?? "dropbox" : "";
        account = refused ? m.name ?? "" : "";
        publish();
        return;
      }
      if (m.op === "flush") {
        // (Every provider's tree saves what waits; the page hears how many changes are left in all.)
        const id = m.id, trees = [...(isCloudKind(provider) ? [tree] : []), ...others.values()];
        void Promise.all(trees.map((t) => t.flush())).then((left) => port.post({ op: "flushed", id, left: left.reduce((a, b) => a + b, 0) }));
        return;
      }
      if (m.op === "fetching") { for (const t of [tree, ...others.values()]) t.receive(m); return; }
      if (m.op === "keep-waiting") { keepText = m.text; return; }
      if (m.op === "no-token" && (m.provider ?? "dropbox") !== provider && others.has(m.provider ?? "dropbox")) return forFolders(m);
      if (isCloudKind(provider)) tree.receive(m);
    };

    return {
      exports: {
        "ossys:fs/cloud@0.5.0": {
          status: () => ({ provider, state: state(), account, pending: pending(), suggested, failed: tree.takeFailures(), unsaved }),
          // (connect, connect-folders, disconnect, test-keys and use-keys: Configure's or a module's alone, since 0.4.2.)
          connect: async (to, remembered, caller) => {
            if (!fromConfigure(caller)) return false;
            const known = HOME_PROVIDERS.find((p) => p.id === to);
            if (!known || known.connects === "none" || !port || guest || !offers().includes(to)) return false;
            // (Another provider is connected: Disconnect comes first, as the section does.)
            if (connection === "mounted" && provider !== to) return false;
            if (connection === "mounted" && !(isCloudKind(provider) && tree.state === "reconnect")) return true;
            if (connection === "none") connection = "connecting";
            port.post({ op: "connect", provider: to, remembered });
            publish();
            return true;
          },
          connectFolders: async (to, caller) => {
            if (!fromConfigure(caller)) return false;
            // (SSH folders that could not connect, or whose connection ended: sshfs started again for each, at once.)
            if (to === "ssh") {
              if (!wanted.some((f) => f.kind === "ssh")) return false;
              // (And those waiting to connect again: now.)
              for (const [path, r] of [...sshfs]) {
                if (r.state === "connect" && !r.child) sshfs.delete(path);
                else if (r.state === "reconnecting" && !r.child) { if (r.timer) clearTimeout(r.timer); r.timer = undefined; r.due = true; }
              }
              void settle();
              return true;
            }
            if (!isCloudKind(to) || !port || guest || !foldersOffered().includes(to)) return false;
            // (/home's provider: connected again as /home, where it refuses.)
            if (cloudHome(to)) { if (tree.state === "reconnect") port.post({ op: "connect", provider: to, remembered: false }); return true; }
            if (provider === to && connection === "connecting") return true;
            if (linked.get(to)?.state === "connected" && others.get(to)?.state !== "reconnect") return true;
            resumed.add(to);
            linked.set(to, { state: "connecting", why: "" });
            port.post({ op: "connect", provider: to, remembered: false, folders: true });
            void settle();
            return true;
          },
          // A provider connected by keys (an S3-compatible bucket): Test, the keys handed over (tested first: the page then
          // keeps them, asks the user once for a bucket this browser has not used, and a connect follows), and the CORS rule
          // for this site. Its code is fetched only now. Only Configure may give keys: any other program could otherwise
          // move /home to a bucket of its own choosing.
          testKeys: async (to, settings, caller) => {
            if (to !== "s3") return `${nameOf(to)} is not connected by keys`;
            if (!fromConfigure(caller)) return KEYS_REFUSED;
            const fetcher: Fetch = (url, init) => net ? net.fetch(url, init) : fetch(url, init);
            return (await (await s3Code()).probeBucket(fetcher, settings, Date.now, ownOrigins())).report;
          },
          useKeys: async (to, settings, caller) => {
            if (to !== "s3" || !port || guest) return `${nameOf(to)} cannot be connected here`;
            if (!fromConfigure(caller)) return KEYS_REFUSED;
            const code = await s3Code();
            const parsed = code.parseS3Settings(settings, ownOrigins());
            if (typeof parsed === "string") return `Not connected: ${parsed}, please.`;
            const who = code.s3Account(parsed);
            // (One bucket a browser: another connected now is disconnected first, so that its listing, its revisions and
            // what waits for it are never sent to this one.)
            const held = [isCloudKind(provider) && tree.kind === "s3" ? tree : null, others.get("s3") ?? null].find((t) => t?.account && t.account !== who.account);
            if (held) return `Not connected: another bucket is connected (${held.account.replace(/^s3:/, "")}). Disconnect it first, then connect this one.`;
            const fetcher: Fetch = (url, init) => net ? net.fetch(url, init) : fetch(url, init);
            const probe = await code.probeBucket(fetcher, settings, Date.now, ownOrigins());
            if (!probe.ok) return probe.report;
            port.post({ op: "keys", provider: to, settings: JSON.stringify({ ...parsed, conditional: probe.conditional, ifMatch: probe.ifMatch, ifNoneMatch: probe.ifNoneMatch }), account: who.account, name: who.name });
            return "";
          },
          // Sync now, and what waits, for Configure ▸ Storage: the tree of `to` (/home's, or one for its folders).
          syncNow: async (to) => {
            const t = isCloudKind(provider) && tree.kind === to && connection === "mounted" ? tree : others.get(to);
            return t ? t.syncNow() : `${nameOf(to)} is not connected.`;
          },
          waiting: (to) => {
            const t = isCloudKind(provider) && tree.kind === to && connection === "mounted" ? tree : others.get(to);
            return t?.waitingList() ?? "";
          },
          // Discard waiting changes (0.5): Configure's alone, after it has asked the user; any other program could
          // otherwise throw away changes no provider has yet.
          discardWaiting: async (to, caller) => {
            if (!fromConfigure(caller)) return "Only Configure's Storage section may discard waiting changes.";
            const t = isCloudKind(provider) && tree.kind === to && connection === "mounted" ? tree : others.get(to);
            return t ? t.discardWaiting() : `${nameOf(to)} is not connected.`;
          },
          corsRule: async (to, preset) => to === "s3" ? (await s3Code()).s3CorsRule((globalThis as { location?: { origin?: string } }).location?.origin ?? "", preset) : "",
          // (Any other program could otherwise have this browser forget the connection, its tokens revoked, and changes
          // the provider refused, held here, dropped.)
          disconnect: async (caller) => {
            if (!fromConfigure(caller)) return false;
            if (connection === "none" && !refused) return false;
            const was = provider;
            if (connection === "mounted") {
              // What waits is saved first (a few seconds at most), then /home is the memory volume again, with what it held.
              if (isCloudKind(was)) await Promise.race([tree.flush(), new Promise((done) => setTimeout(done, 10_000))]);
              await unmountHome(was === "folder" ? "the folder was disconnected" : `${nameOf(was)} was disconnected`);
            }
            port?.post({ op: "disconnect", provider: was });
            if (folder) { await fileswitch.unregisterAsync("homefolder"); folder = null; }
            if (isCloudKind(was) || was === "") {
              // And this browser forgets the account's files: the contents, the listing and its cursor.
              await tree.forget();
              tree = made();
              await register();
            }
            connection = "none";
            provider = "";
            refused = unsaved = false;
            account = "";
            publish();
            void settle();
            return true;
          },
        },
      },
      async final() {
        for (const path of [...mounted.keys()]) await unmountFolder(path);
        for (const path of [...sshfs.keys()]) await stopSsh(path);
        for (const t of [tree, ...others.values()]) t.close();
        await fileswitch.unregisterAsync("cloudfs");
        if (folder) await fileswitch.unregisterAsync("homefolder");
      },
    };
  },
} satisfies ModuleDefinition;
