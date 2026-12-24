// The system image as it is served and kept (packages/image builds it): a manifest listing every
// file with the hash of its contents, and a blob for each hash. A blob is fetched the first time
// it is wanted and kept in the browser's private file storage, so later visits need no network.
// HTTPFS (the filing system at "/") reads the image through this; so does the page, for the few
// files of the desktop's look it needs before any module runs. From format 5 the
// list itself is in pieces: manifest.json holds the top of the tree, and a large
// directory's part is a blob of its own, read when something there is first looked for. A program's start list
// (`along`) names the small blobs it reads as it starts, fetched side by side when the program itself is not kept.
import { bundleMembers } from "./bundle.ts";

export { bundleMembers };

/**
 * `packed`: the blob is served gzipped, as blobs/<hash>.gzip (the hash is of what it holds unpacked).
 * `bundle`: the file is fetched with the other small files under that directory, in one blob (format 4).
 */
export interface ManifestFile { hash: string; size: number; mode: number; packed?: number; bundle?: string }
/**
 * A bundle: one blob holding the contents of every file whose `bundle` names it, each distinct
 * content once, in the order of the files' paths (sorted as strings), one after another.
 */
export interface ManifestBundle { hash: string; size: number; packed?: number }
/**
 * A piece of the list (format 5): a blob of JSON, a ManifestPiece, named by its hash. `group`: the
 * directory is that group's, with `mode` its own: the sign-in gate gives the piece, and
 * every blob only it names, only to the group's members.
 */
export interface ManifestPieceRef { hash: string; size: number; packed?: number; group?: string; mode?: number }
/** A blob named by its hash (a start list's entries, see Manifest's `along`). */
export interface BlobRef { hash: string; size: number; packed?: number }
/**
 * Format 1: files only. Format 2 adds `links`, each path's symbolic link and what it holds. Format 3
 * adds `packed`. Format 4 adds `bundles` (by directory) and a file's `bundle`. Format 5
 * adds `pieces`: what is under each of those directories is listed in that piece, not here, and is
 * read the first time something there is looked for; and `whole`, the whole image's entries and bytes.
 * Two optional fields came later within format 5, which a reader that knows neither passes over: `built`, when the image
 * was built (seconds since 1970), every file's and directory's time; and `along`, the start lists: by the first 16 hex
 * digits of a program's hash, the hash of a blob of JSON, a StartList, naming the small blobs (files', bundles' and
 * pieces') the program reads as it starts (see ImageStore's #readAhead). (Once pieces are read, ImageStore's `manifest`
 * holds what they listed too.)
 */
export interface Manifest {
  format: number; files: Record<string, ManifestFile>; links?: Record<string, string>; bundles?: Record<string, ManifestBundle>;
  pieces?: Record<string, ManifestPieceRef>; whole?: { entries: number; bytes: number }; built?: number; along?: Record<string, string>;
}
/** A start list's blob: each blob as [hash, size] or [hash, size, packed size], in the order the program first read them. */
export interface StartList { format: 1; blobs: ([string, number] | [string, number, number])[] }

/**
 * How many requests reading ahead may share with readers' own (a browser's connections to one server over HTTP/1.1): the
 * lane takes what of these readers leave, less one kept free, so that a reader never waits for a connection behind it.
 */
export const AHEAD_AT_ONCE = 6;
/** A start list's blob larger than this is not read ahead (the size of a file a bundle holds). */
export const AHEAD_UP_TO = 256 * 1024;
/** The bytes read ahead and not yet taken, at most, at any time. */
export const AHEAD_BYTES = 16 << 20;
/** A blob read ahead and not taken in this long is let go. */
export const AHEAD_FOR_MS = 60_000;
/**
 * A request of the lane's not answered whole in this long is given up (aborted): one on a connection that died (a network
 * changed) would otherwise hold its place among AHEAD_AT_ONCE, and a reader waiting on it, until TCP gave up, minutes later.
 */
export const AHEAD_TIMEOUT_MS = 10_000;
/**
 * A reader that wants a blob the lane has on the wire waits this long for it, then asks for it itself, at a reader's
 * priority, and takes whichever comes first (the lane's is low priority, which a browser defers behind others).
 */
export const AHEAD_GRACE_MS = 50;
/**
 * Fetching ahead for the applications a viewer shows (ImageStore's fetchAhead, ADR 0113): the bytes on the wire one call
 * may fetch, the bytes a session may, and how many of its requests go at once.
 */
export const FAR_BYTES = 24 << 20;
export const FAR_SESSION_BYTES = 64 << 20;
export const FAR_AT_ONCE = 2;
/** A piece's contents: its directory, and the files, links, bundles and pieces under it. */
export interface ManifestPiece { format: 5; piece: string; files: Record<string, ManifestFile>; links: Record<string, string>; bundles: Record<string, ManifestBundle>; pieces: Record<string, ManifestPieceRef> }

/** Where fetched blobs (and the last manifest) are kept between visits. */
export interface BlobCache {
  get(name: string): Promise<Uint8Array | null>;
  put(name: string, data: Uint8Array): Promise<void>;
  /** The names kept, and the removal of one (both optional: the page's sweep of what the image no longer names, `ImageStore.sweep`, needs them). */
  names?(): Promise<string[]>;
  remove?(name: string): Promise<void>;
}

/** A cache entry named by the hash of its contents (the others: `manifest.json`, `swept`). */
const BLOB_NAME = /^[0-9a-f]{64}$/;

/** Where the cache notes the manifest it last swept (see ImageStore's sweep). */
export const SWEPT = "swept";

/** A directory of the origin's private file system, where there is one; otherwise memory. */
export async function openBlobCache(name = "ossys-image"): Promise<BlobCache> {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } } }).navigator?.storage;
  if (storage?.getDirectory) {
    try {
      const dir = await (await storage.getDirectory()).getDirectoryHandle(name, { create: true });
      return {
        async get(name) {
          try {
            return new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
          } catch {
            return null;
          }
        },
        async put(name, data) {
          const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await writable.write(data as Uint8Array<ArrayBuffer>);
          await writable.close();
        },
        async names() {
          const out: string[] = [];
          for await (const key of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) out.push(key);
          return out;
        },
        async remove(name) { await dir.removeEntry(name); },
      };
    } catch {
      // Private browsing and some embedded contexts refuse storage. Carry on without it.
    }
  }
  const memory = new Map<string, Uint8Array>();
  return { get: async (name) => memory.get(name) ?? null, put: async (name, data) => { memory.set(name, data); }, names: async () => [...memory.keys()], remove: async (name) => { memory.delete(name); } };
}

/** Blobs larger than this are not held in memory once read (see ImageStore's blob). */
export const HELD_UP_TO = 4 << 20;

/**
 * An executable file of this size or more is asked for as WebAssembly (`programUrl`), so that the response the browser keeps
 * in its HTTP cache is one an engine may keep compiled code beside (ADR 0110). Smaller programs compile in a few ms.
 */
export const COMPILED_FROM = 1 << 20;

/**
 * A program's blob asked for as WebAssembly: `blobs/<hash>[.gzip]?wasm`, which a server may answer with its contents (a
 * packed one as `Content-Encoding: gzip`) and `Content-Type: application/wasm`. One that answers as for the name without
 * the query loses nothing but the kept code: a packed blob is unpacked here as ever (#checked).
 */
export const programUrl = (base: string | URL, file: BlobRef): string => new URL(`blobs/${file.hash}${file.packed ? ".gzip" : ""}?wasm`, base).href;

/** Whether a file is one of the image's programs whose blob is asked for as WebAssembly (programUrl). */
export const isProgram = (file: ManifestFile): boolean => file.size >= COMPILED_FROM && (file.mode & 0o111) !== 0 && !file.bundle;

/**
 * What the host the kernel runs in is told of the image's programs (isProgram), so that the engine compiles each from a
 * response the browser keeps compiled code beside (packages/desktop/src/compiled.ts, ADR 0110); one realm: HTTPFS runs in
 * the kernel's worker. `reading`: a program's blob is wanted (the kernel is about to read and hash it), with its programUrl;
 * `fetched`: its response has come from the network, given to the host, the reader keeping a clone of it (the two read one
 * body, so the engine compiles the bytes the reader checks).
 */
export const programHooks: { reading?: (hash: string, url: string) => void; fetched?: (hash: string, res: Response) => void } = {};

/** Kept blobs of this size or more are taken as checked when they were kept (see ImageStore's #fetchBlob). */
export const TRUSTED_KEPT = 1 << 20;

/**
 * Thrown when the server behind a sign-in gate answers that the session has ended:
 * 401, or a redirect to its sign-in page. The page hears of it on the channel `ossys-session` and
 * offers "Sign in again"; the read can be tried again after.
 */
export class SignedOutError extends Error {
  constructor() { super("the session with OSSys's server has ended: sign in again"); this.name = "SignedOutError"; }
}

/** The channel the page and the image's readers share news of the session on. */
export const SESSION_CHANNEL = "ossys-session";

/** Whether the gate answered that the session has ended. */
const endedBy = (res: Response): boolean => res.status === 401 || (res.redirected && new URL(res.url).pathname === "/login");

function signedOut(res: Response): boolean {
  if (!endedBy(res)) return false;
  try {
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.postMessage({ type: "signed-out" });
    channel.close();
  } catch {
    // (No BroadcastChannel: the error alone says it.)
  }
  return true;
}

async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * `base` is the URL of the image directory (holding manifest.json and blobs/). A reader that is not the filing system
 * leaves the keeping of the manifest to it (`keepManifest` false). `image`: the SHA-256 (hex) of the manifest the running
 * page was built with (a production build's; none on the dev server or in Node). Online the manifest served is used, as
 * ever; with no network only that one: the page and the kernel it runs are that build's, and a newer image's programs
 * need what only a newer kernel has. It is the copy kept here if that is the one, else the service worker's own copy of
 * its build's (vite.config.ts), else none at all. `aheadTimeout`: AHEAD_TIMEOUT_MS in its place (for tests).
 */
export interface ImageOptions { base: string; cache: BlobCache; fetch: typeof fetch; log(message: string): void; keepManifest?: boolean; image?: string; aheadTimeout?: number }

/** Where a production build's service worker keeps its build's manifest (vite.config.ts), in its cache of the app's files. */
export const keptManifestKey = (base: string, image: string): string => new URL(`manifest.json?image=${image}`, base).href;

export class ImageStore {
  readonly #o: ImageOptions;
  readonly #loaded = new Map<string, Promise<Uint8Array>>();
  /** Bundles opened this session: each content in it, by hash (see #fetchBlob). */
  readonly #bundles = new Map<string, Promise<Map<string, Uint8Array>>>();
  /** Pieces of the list being read or read (format 5), and those read. */
  readonly #pieces = new Map<string, Promise<void>>();
  readonly #read = new Set<string>();
  /** Blobs of start lists, read ahead or waiting their turn, by hash, until a reader takes one (see #readAhead). */
  readonly #ahead = new Map<string, Ahead>();
  /** Those waiting their turn, in order; how many are being had; the bytes held for #ahead. */
  readonly #lane: Ahead[] = [];
  #running = 0;
  /** Readers' own downloads under way (#network), which the lane leaves room for. */
  #reading = 0;
  #aheadBytes = 0;
  /** The start lists begun this session; the blobs on their way from the network, by hash; those that came this session. */
  readonly #lists = new Set<string>();
  readonly #wire = new Map<string, Wire>();
  readonly #came = new Set<string>();
  /** The image's programs asked for (isProgram), by hash: each is downloaded by its programUrl. */
  readonly #programs = new Set<string>();
  /** Blobs fetched ahead for applications this session (fetchAhead), by hash, and the bytes that took on the wire. */
  readonly #far = new Set<string>();
  #farBytes = 0;
  manifest!: Manifest;
  /** True if the manifest came from the cache because the network was unreachable. */
  offline = false;
  #digest = "";

  constructor(options: ImageOptions) { this.#o = options; }

  async load(): Promise<void> {
    let text: string;
    try {
      const image = this.#o.image;
      const fetched = async (cache: RequestCache) => {
        const res = await this.#o.fetch(new URL("manifest.json", this.#o.base), { cache });
        if (signedOut(res)) throw new SignedOutError();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      };
      let bytes = await fetched("no-cache");
      // Pinned to a build, a manifest that is not the build's is asked for again past the browser's cache: Firefox with
      // no network answers a fetch from its HTTP cache, which may hold a newer image's manifest; then this one fails.
      // (Online, the page is fetched fresh, so its build's manifest is the one served, bar a deploy in between.)
      this.#digest = await sha256(bytes);
      if (image && this.#digest !== image) { bytes = await fetched("no-store"); this.#digest = await sha256(bytes); }
      text = new TextDecoder().decode(bytes);
      // (Kept behind, not waited for: the browser's file storage may be busy with the blobs another reader is keeping.)
      if (this.#o.keepManifest !== false) void this.#o.cache.put("manifest.json", bytes).catch(() => {});
    } catch (e) {
      const cached = await this.#keptManifest();
      if (!cached) {
        const why = e instanceof Error ? e.message : String(e);
        throw new Error(this.#o.image ? `could not fetch the image manifest (${why}), and this version's is not kept` : `could not fetch the image manifest (${why}) and none is cached`, { cause: e });
      }
      this.#o.log("image server unreachable: using the cached image");
      text = new TextDecoder().decode(cached);
      this.offline = true;
    }
    const manifest = JSON.parse(text) as Manifest;
    // (A manifest of format 1, cached from an older image, has no links and means what it meant.)
    if (![1, 2, 3, 4, 5].includes(manifest.format) || typeof manifest.files !== "object") throw new Error("unsupported image manifest");
    this.manifest = manifest;
  }

  /** The manifest kept for when there is no network: the last one fetched, or (`image`) only the running build's. */
  async #keptManifest(): Promise<Uint8Array | null> {
    const image = this.#o.image;
    const cached = await this.#o.cache.get("manifest.json");
    if (!image) return cached;
    if (cached && (await sha256(cached)) === image) return cached;
    try {
      const caches = (globalThis as { caches?: CacheStorage }).caches;
      const hit = await caches?.match(keptManifestKey(this.#o.base, image));
      const bytes = hit ? new Uint8Array(await hit.arrayBuffer()) : null;
      return bytes && (await sha256(bytes)) === image ? bytes : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads the piece of the list for `dir` (format 5), once: its blob is had as any other (memory,
   * the cache, the network, checked against the hash its parent list gives) and what it lists joins
   * the manifest. Rejects if it cannot be had, or says something outside its directory.
   */
  piece(dir: string): Promise<void> {
    let pending = this.#pieces.get(dir);
    if (!pending) {
      const ref = this.manifest.pieces?.[dir];
      if (!ref) return Promise.reject(new Error(`image: no piece ${dir}`));
      pending = this.#fetchBlob({ ...ref, mode: 0o444 }).then((data) => {
        const piece = JSON.parse(new TextDecoder().decode(data)) as ManifestPiece;
        const inside = (path: string) => path.startsWith(`${dir}/`);
        if (piece.format !== 5 || piece.piece !== dir || typeof piece.files !== "object") throw new Error(`image: piece ${dir} is not one`);
        if (![piece.files, piece.links, piece.pieces].every((r) => Object.keys(r ?? {}).every(inside)) || !Object.keys(piece.bundles ?? {}).every((b) => b === dir || inside(b))) throw new Error(`image: piece ${dir} lists something outside it`);
        const m = this.manifest;
        Object.assign(m.files, piece.files);
        m.links = Object.assign(m.links ?? {}, piece.links);
        m.bundles = Object.assign(m.bundles ?? {}, piece.bundles);
        m.pieces = Object.assign(m.pieces ?? {}, piece.pieces);
        this.#read.add(dir);
        this.pieceRead(piece);
      });
      this.#pieces.set(dir, pending);
      pending.catch(() => this.#pieces.delete(dir));
    }
    return pending;
  }

  /** Told of each piece as it joins the manifest (HTTPFS adds it to its tree). */
  protected pieceRead(piece: ManifestPiece): void { void piece; }

  /** The piece not yet read that `path` (a file or directory) lies in or names, the outermost; null if every one on its way is read. */
  pieceFor(path: string): string | null {
    const pieces = this.manifest.pieces;
    if (!pieces) return null;
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (Object.hasOwn(pieces, dir) && !this.#read.has(dir)) return dir;
    }
    return null;
  }

  /** Reads every piece on the way to `path`, outermost first. */
  async reach(path: string): Promise<void> {
    for (let dir = this.pieceFor(path); dir !== null; dir = this.pieceFor(path)) await this.piece(dir);
  }

  /**
   * A file's contents: from memory, else the cache, else the network (checked against its hash).
   * One larger than HELD_UP_TO is not held here once it has come: whoever asked holds it (an open
   * file), and a later reader reads the browser's storage again. (The compiler would otherwise
   * stay in the kernel's worker for the session; the kernel keeps programs compiled, so a program
   * is read once a session either way.)
   */
  blob(file: ManifestFile): Promise<Uint8Array> {
    let pending = this.#loaded.get(file.hash);
    if (!pending) {
      const loading = this.#fetchBlob(file);
      pending = loading;
      this.#loaded.set(file.hash, loading);
      loading.then(() => { if (file.size > HELD_UP_TO) this.#loaded.delete(file.hash); }, () => this.#loaded.delete(file.hash));
    }
    return pending;
  }

  /** The file at a path from the image's root ("usr/themes/Modern/theme.css"), or null if there is none or it cannot be had. (No links are followed.) */
  async read(path: string): Promise<Uint8Array | null> {
    if (this.pieceFor(path) !== null && !(await this.reach(path).then(() => true, () => false))) return null;
    const file = Object.hasOwn(this.manifest.files, path) ? this.manifest.files[path] : undefined;
    return file ? this.blob(file).catch(() => null) : null;
  }

  /** The names of the files directly in a directory, sorted. */
  async list(dir: string): Promise<string[]> {
    if (this.pieceFor(dir) !== null && !(await this.reach(dir).then(() => true, () => false))) return [];
    const names: string[] = [];
    for (const path of Object.keys(this.manifest.files)) if (path.startsWith(`${dir}/`) && !path.includes("/", dir.length + 1)) names.push(path.slice(dir.length + 1));
    return names.sort();
  }

  /**
   * A bundle's contents, by hash: the bundle's blob is had as any other (memory, the cache, the
   * network, checked against its hash) and kept whole, as one entry of the cache; its parts are held
   * for the rest of the session. So the first header a compiler opens brings the directory's few
   * hundred others with it, in one request, and nothing is fetched for a directory nobody opens.
   */
  #bundle(name: string): Promise<Map<string, Uint8Array>> | null {
    const entry = this.manifest.bundles?.[name];
    if (!entry) return null;
    let pending = this.#bundles.get(name);
    if (!pending) {
      pending = this.#fetchBlob({ ...entry, mode: 0o444 }).then((data) => {
        const parts = new Map<string, Uint8Array>();
        let at = 0;
        for (const [hash, size] of bundleMembers(this.manifest.files, name)) {
          if (at + size > data.length) throw new Error(`bundle ${name}: shorter than its files`);
          parts.set(hash, data.slice(at, at + size));
          at += size;
        }
        if (at !== data.length) throw new Error(`bundle ${name}: longer than its files`);
        return parts;
      });
      this.#bundles.set(name, pending);
      pending.catch(() => this.#bundles.delete(name));
    }
    return pending;
  }

  /**
   * Removes from the cache the entries this image no longer names (what earlier releases left): a file's blob, a
   * bundle's, a piece's. The page runs it when idle, never the kernel's worker. `between` is awaited before each
   * step (the page makes it wait for an idle moment, so no read has more than one of these before it). Nothing is
   * done when the manifest is the cache's own copy (offline), when this manifest was the last swept (noted under
   * `swept`), or when the cache cannot list. A piece is read from the cache if it is there, and fetched only if
   * entries remain that it might name: one that cannot be had because the gate refuses it (403, a group's) names
   * nothing for this user, and any other failure stops the sweep with nothing removed. What is removed is only
   * ever a cache entry named by a hash, so a reader that wants it finds a miss and fetches it again; it is never an
   * error. Returns the number removed (-1 if it did not run).
   */
  async sweep(between: () => Promise<void> = async () => {}): Promise<number> {
    const cache = this.#o.cache;
    if (this.offline || !this.#digest || !cache.names || !cache.remove) return -1;
    const noted = await cache.get(SWEPT);
    if (noted && new TextDecoder().decode(noted) === this.#digest) return -1;
    const doomed = new Set((await cache.names()).filter((n) => BLOB_NAME.test(n)));
    const name = (...hashes: (string | undefined)[]) => { for (const h of hashes) if (h) doomed.delete(h); };
    const m = this.manifest;
    for (const f of Object.values(m.files)) name(f.hash);
    for (const b of Object.values(m.bundles ?? {})) name(b.hash);
    for (const p of Object.values(m.pieces ?? {})) name(p.hash);
    for (const list of Object.values(m.along ?? {})) name(list);
    // (The pieces already read join `this.manifest`, so the walk below meets their contents again: harmless.)
    const later: ManifestPieceRef[] = [];
    const visit = async (ref: ManifestPieceRef, network: boolean): Promise<void> => {
      if (doomed.size === 0) return;
      await between();
      let data: Uint8Array;
      const cached = await cache.get(ref.hash);
      if (cached && cached.length === ref.size && (await sha256(cached)) === ref.hash) data = cached;
      else if (!network) { later.push(ref); return; }
      else {
        try { data = await this.#fetchBlob({ ...ref, mode: 0o444 }); } catch (e) { if (/HTTP 403\b/.test(String(e))) return; throw e; }
      }
      const piece = JSON.parse(new TextDecoder().decode(data)) as ManifestPiece;
      for (const f of Object.values(piece.files ?? {})) name(f.hash);
      for (const b of Object.values(piece.bundles ?? {})) name(b.hash);
      for (const p of Object.values(piece.pieces ?? {})) name(p.hash);
      for (const p of Object.values(piece.pieces ?? {})) await visit(p, network);
    };
    try {
      for (const ref of Object.values(m.pieces ?? {})) await visit(ref, false);
      for (const ref of later.splice(0)) await visit(ref, true);
    } catch {
      return -1; // (The list is not whole: removing by it could remove what is named.)
    }
    let removed = 0;
    for (const entry of doomed) {
      await between();
      try { await cache.remove(entry); removed++; } catch { /* (Gone, or held by a write begun elsewhere: left.) */ }
    }
    await cache.put(SWEPT, new TextEncoder().encode(this.#digest)).catch(() => {});
    return removed;
  }

  async #fetchBlob(file: ManifestFile): Promise<Uint8Array> {
    // (A file in a bundle comes from it; should the bundle fail, the file is fetched alone, as before.)
    const bundle = file.bundle ? this.#bundle(file.bundle) : null;
    if (bundle) {
      const part = await bundle.then((parts) => parts.get(file.hash), () => undefined);
      if (part && part.length === file.size) return part;
    }
    // (Read ahead by a start list: taken. Should that fail, or not come within a moment, the reader asks for it itself,
    // and reports what it meets: #joined.)
    const early = this.#ahead.size ? this.#take(file.hash) : undefined;
    if (early) {
      const data = await this.#joined(file, early);
      if (data.length === file.size) { this.#startList(file); return data; }
    }
    if (isProgram(file)) {
      this.#programs.add(file.hash);
      programHooks.reading?.(file.hash, programUrl(this.#o.base, file));
    }
    const kept = await this.#kept(file);
    if (kept) return kept;
    const fetching = this.#network(file, false);
    // Not kept: a first visit, or the first since this program changed. What it reads as it starts comes side by side
    // with it, while it downloads (a kept program, the usual case, never gets here).
    this.#startList(file);
    return fetching;
  }

  /**
   * A blob from the cache if it is there and whole. A large kept blob of the right size is not hashed again (the compiler
   * is 60 MB: 0.1 to 0.2 s each session). What is trusted: that the cache's file named by a hash holds that blob. Why:
   * the cache is written only below, after the bytes were checked against their hash; a write (createWritable) goes to a
   * swap file that takes the entry's place only when closed, so an interrupted one leaves nothing, never a part; and the
   * store is this origin's own, which no program reaches (OPFSFS keeps a directory of its own). Not guarded against:
   * storage damaged under the browser, or the origin's own scripts (developer tools) writing there. Small blobs are
   * still checked, as that costs nothing worth saving.
   */
  async #kept(file: BlobRef): Promise<Uint8Array | null> {
    const cached = await this.#o.cache.get(file.hash);
    return cached && cached.length === file.size && (cached.length >= TRUSTED_KEPT || (await sha256(cached)) === file.hash) ? cached : null;
  }

  /**
   * A blob from the network, checked against its hash and kept. One already on its way is joined. `quiet` (reading
   * ahead): an ended session is not told of, and the request is marked as less urgent than a reader's.
   */
  #network(file: BlobRef, quiet: boolean): Promise<Uint8Array> {
    const under = this.#wire.get(file.hash);
    if (under) return quiet || !under.quiet ? under.fetching : this.#joined(file, under.fetching);
    return this.#request(file, quiet).fetching;
  }

  /** A request of the network's for `file`, on the wire under its hash; a reader's counted among readers'. */
  #request(file: BlobRef, quiet: boolean): Wire {
    const abort = new AbortController();
    const fetching = this.#download(file, quiet, abort);
    const wire: Wire = { fetching, quiet, abort };
    this.#wire.set(file.hash, wire);
    if (!quiet) {
      this.#reading++;
      void fetching.catch(() => {}).finally(() => { this.#reading--; this.#pump(); });
    }
    // (Only its own entry is cleared: a reader's request may have taken the place of a quiet one.)
    const done = () => { if (this.#wire.get(file.hash) === wire) this.#wire.delete(file.hash); };
    fetching.then(() => { done(); this.#came.add(file.hash); }, done);
    return wire;
  }

  /**
   * What a reader has of a blob the lane is having (taken from #ahead, or a quiet request on the wire): it, if it comes
   * within AHEAD_GRACE_MS; else the reader asks for it itself, at a reader's priority, the lane's quiet request (if that is
   * what is on the wire) given up, and whichever comes first is had. The lane's failing has the reader ask at once, so that
   * it reports what it meets.
   */
  #joined(file: BlobRef, lane: Promise<Uint8Array>): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      let own = false;
      const ask = () => {
        if (own) return;
        own = true;
        clearTimeout(timer);
        const under = this.#wire.get(file.hash);
        if (under && !under.quiet) { under.fetching.then(resolve, reject); return; }
        // (The lane's request makes way: its place among AHEAD_AT_ONCE comes free now, not when it ends.)
        under?.abort.abort();
        this.#request(file, false).fetching.then(resolve, reject);
      };
      const timer = setTimeout(ask, AHEAD_GRACE_MS);
      lane.then((data) => { clearTimeout(timer); resolve(data); }, ask);
    });
  }

  async #download(file: BlobRef, quiet: boolean, abort: AbortController): Promise<Uint8Array> {
    // (A packed blob is unpacked when it has come, and kept unpacked: a later read needs no unpacking.)
    const url = this.#programs.has(file.hash) ? programUrl(this.#o.base, file) : new URL(`blobs/${file.hash}${file.packed ? ".gzip" : ""}`, this.#o.base);
    if (!quiet) {
      const res = await this.#o.fetch(url);
      const told = programHooks.fetched && res.ok && this.#programs.has(file.hash) ? programHooks.fetched : undefined;
      if (!told) return this.#checked(file, res);
      const mine = res.clone();
      told(file.hash, res);
      return this.#checked(file, mine);
    }
    // The lane's: given up after AHEAD_TIMEOUT_MS, body and all (aborted, and failed even where a fetch ignores its signal),
    // or when a reader asks for the blob itself (#joined).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error(`blob ${file.hash}: not had in time`)); abort.abort(); }, this.#o.aheadTimeout ?? AHEAD_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      abort.signal.addEventListener("abort", () => reject(new Error(`blob ${file.hash}: given up`)), { once: true });
    });
    late.catch(() => {});
    try {
      return await Promise.race([this.#o.fetch(url, { priority: "low", signal: abort.signal } as RequestInit).then((res) => this.#checked(file, res, true)), late]);
    } finally { clearTimeout(timer); }
  }

  /** A response's blob, checked against its hash, and kept. */
  async #checked(file: BlobRef, res: Response, quiet = false): Promise<Uint8Array> {
    if (quiet ? endedBy(res) : signedOut(res)) throw new SignedOutError();
    if (!res.ok) throw new Error(`blob ${file.hash}: HTTP ${res.status}`);
    let data = new Uint8Array(await res.arrayBuffer());
    // (Unless the server sent it with Content-Encoding, so that the browser has unpacked it already:
    // the name is not one servers take for a compressed file's, but the bytes say.)
    if (file.packed && data[0] === 0x1f && data[1] === 0x8b) {
      data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    }
    if ((await sha256(data)) !== file.hash) throw new Error(`blob ${file.hash}: contents do not match their hash`);
    // (Kept for next time without waiting: a first visit writes a file for each one it reads.)
    void this.#o.cache.put(file.hash, data).catch(() => {});
    return data;
  }

  /** The start list of the program `file` holds, if it has one, read ahead (once a session). */
  #startList(file: ManifestFile): void {
    const along = this.manifest.along;
    const list = along && Object.hasOwn(along, file.hash.slice(0, 16)) ? along[file.hash.slice(0, 16)] : undefined;
    if (typeof list === "string" && BLOB_NAME.test(list) && !this.#lists.has(list)) {
      this.#lists.add(list);
      void this.#readAhead(list).catch(() => {});
    }
  }

  /**
   * Reads ahead what a start list names: its blobs are had (the cache, else the network) side by side (#pump), in the
   * list's order, and held in #ahead until a reader asks for one (#fetchBlob, for files, bundles and pieces alike), for
   * AHEAD_FOR_MS at most. A reader never waits behind the lane: one asking for a blob still waiting its turn has it
   * itself, at once, one on the wire is asked for by the reader too after AHEAD_GRACE_MS (#joined), a request of the
   * lane's is given up after AHEAD_TIMEOUT_MS, and one connection of AHEAD_AT_ONCE is always left to readers. Only blobs of AHEAD_UP_TO or less,
   * AHEAD_BYTES held at most, none this session has had from the network or is having. Nothing is applied: a piece read ahead joins the tree only when a lookup asks for it, as before, so
   * HTTPFS's numbering of what is in the tree (which a checkpoint keeps) does not change. Every failure is silent:
   * the reader then asks for the blob itself, and reports what it meets as ever.
   */
  async #readAhead(hash: string): Promise<void> {
    const cached = await this.#o.cache.get(hash);
    const data = cached && (await sha256(cached)) === hash ? cached : await this.#network({ hash, size: 0 }, true);
    const list = JSON.parse(new TextDecoder().decode(data)) as StartList;
    if (list?.format !== 1 || !Array.isArray(list.blobs)) return;
    const added: Ahead[] = [];
    for (const entry of list.blobs) {
      const [h, size, packed] = Array.isArray(entry) ? entry : [];
      if (typeof h !== "string" || !BLOB_NAME.test(h) || typeof size !== "number" || !(size >= 0 && size <= AHEAD_UP_TO) || (packed !== undefined && typeof packed !== "number")) continue;
      if (this.#ahead.has(h) || this.#came.has(h) || this.#wire.has(h)) continue;
      if (this.#aheadBytes + size > AHEAD_BYTES) break;
      this.#aheadBytes += size;
      const ref: BlobRef = { hash: h, size, ...(packed ? { packed } : {}) };
      let start!: (free: () => void) => void;
      const promise = new Promise<Uint8Array>((resolve, reject) => { start = (free) => { this.#obtain(ref, free).then(resolve, reject); }; });
      promise.catch(() => {});
      const ahead: Ahead = { ref, promise, started: false, start };
      this.#ahead.set(h, ahead);
      this.#lane.push(ahead);
      added.push(ahead);
    }
    this.#pump();
    // (What is not taken in time is let go.)
    const timer = setTimeout(() => { for (const a of added) if (this.#ahead.get(a.ref.hash) === a) this.#drop(a); }, AHEAD_FOR_MS) as unknown as { unref?: () => void };
    timer.unref?.();
  }

  /**
   * A blob for the lane: the cache's, else the network's, asked quietly. One a reader already has on the wire is joined,
   * and its place in the lane given back at once (`free`): that request is counted among readers', not twice.
   */
  async #obtain(ref: BlobRef, free: () => void): Promise<Uint8Array> {
    const kept = await this.#kept(ref);
    if (kept) return kept;
    const under = this.#wire.get(ref.hash);
    if (under && !under.quiet) { free(); return under.fetching; }
    return this.#network(ref, true);
  }

  /** Starts the lane's next blobs: as many as leave one of AHEAD_AT_ONCE free beside the readers' downloads. */
  #pump(): void {
    while (this.#running + this.#reading < AHEAD_AT_ONCE - 1 && this.#lane.length) {
      const next = this.#lane.shift()!;
      if (next.started) continue;
      next.started = true;
      this.#running++;
      let freed = false;
      const free = () => { if (freed) return; freed = true; this.#running--; this.#pump(); };
      next.start(free);
      void next.promise.catch(() => {}).finally(free);
    }
  }

  /**
   * Fetches ahead, at the lowest priority, what a first start of the applications in `dirs` (application directories,
   * from the image's root) would download: each file directly in one that has a start list (its program; the list says
   * what it reads as it starts), and the blobs its list names, each by the URL a reader would ask, so that the start finds
   * them in the browser's HTTP cache (every blob is immutable). The bytes only pass through: nothing is held, hashed or
   * kept here (the start reads, checks and keeps them as ever), bar the small list itself. Left out: everything when the
   * store is offline; a directory of a group's (the gate gives its blobs to members only); a program the cache keeps (its
   * start reads nothing ahead); blobs this session has had, is having, or has fetched ahead. At most FAR_BYTES a call and
   * FAR_SESSION_BYTES a session on the wire, FAR_AT_ONCE requests at once and one program at a time (in the viewer's
   * order, so the first comes whole soonest), each given up when `signal` aborts or after AHEAD_TIMEOUT_MS and a second a
   * 128 KiB. Every failure is silent. Answers the bytes on the wire it planned.
   */
  async fetchAhead(dirs: string[], signal: AbortSignal): Promise<number> {
    if (this.offline || signal.aborted) return 0;
    const along = this.manifest.along ?? {};
    let kept: Set<string> | null = null;
    try { kept = this.#o.cache.names ? new Set(await this.#o.cache.names()) : null; } catch { /* (asked of every blob, then) */ }
    const has = async (ref: BlobRef) => (kept ? kept.has(ref.hash) : (await this.#kept(ref)) !== null);
    const plan: { ref: BlobRef; url: string }[] = [];
    const room = () => Math.min(FAR_BYTES, FAR_SESSION_BYTES - this.#farBytes);
    let planned = 0;
    /** Adds a blob to fetch; false once the bytes allowed are used. */
    const add = async (ref: BlobRef, url: string): Promise<boolean> => {
      const h = ref.hash;
      if (this.#far.has(h) || this.#came.has(h) || this.#wire.has(h) || this.#loaded.has(h) || this.#ahead.has(h) || plan.some((p) => p.ref.hash === h) || (await has(ref))) return true;
      const wire = ref.packed ?? ref.size;
      if (planned + wire > room()) return false;
      planned += wire;
      plan.push({ ref, url });
      return true;
    };
    const blobUrl = (ref: BlobRef) => new URL(`blobs/${ref.hash}${ref.packed ? ".gzip" : ""}`, this.#o.base).href;
    try {
      outer: for (const dir of dirs) {
        if (signal.aborted) break;
        if (this.#grouped(dir)) continue;
        for (const name of await this.list(dir)) {
          const file = this.manifest.files[`${dir}/${name}`];
          const list = file && Object.hasOwn(along, file.hash.slice(0, 16)) ? along[file.hash.slice(0, 16)] : undefined;
          if (!file || typeof list !== "string" || !BLOB_NAME.test(list) || this.#lists.has(list) || (await has(file))) continue;
          if (!(await add(file, isProgram(file) ? programUrl(this.#o.base, file) : blobUrl(file)))) break outer;
          const cached = await this.#o.cache.get(list);
          const data = cached && (await sha256(cached)) === list ? cached : await this.#network({ hash: list, size: 0 }, true);
          const blobs = (JSON.parse(new TextDecoder().decode(data)) as StartList)?.blobs;
          for (const entry of Array.isArray(blobs) ? blobs : []) {
            const [h, size, packed] = Array.isArray(entry) ? entry : [];
            if (typeof h !== "string" || !BLOB_NAME.test(h) || typeof size !== "number" || !(size >= 0 && size <= AHEAD_UP_TO) || (packed !== undefined && typeof packed !== "number")) continue;
            const ref: BlobRef = { hash: h, size, ...(packed ? { packed } : {}) };
            if (!(await add(ref, blobUrl(ref)))) break outer;
          }
        }
      }
    } catch { /* (A piece or a list that could not be had: what was planned is fetched.) */ }
    if (signal.aborted || !plan.length) return 0;
    this.#farBytes += planned;
    for (const { ref } of plan) this.#far.add(ref.hash);
    let program: Promise<void> = Promise.resolve();
    const next = async (): Promise<void> => {
      for (let p = plan.shift(); p && !signal.aborted; p = plan.shift()) {
        const wire = p.ref.packed ?? p.ref.size;
        const going = (p.ref.size > AHEAD_UP_TO ? program : Promise.resolve()).then(() => (signal.aborted ? undefined : this.#passThrough(p.url, wire, signal))).catch(() => {});
        if (p.ref.size > AHEAD_UP_TO) program = going;
        await going;
      }
    };
    await Promise.all(Array.from({ length: FAR_AT_ONCE }, next));
    return planned;
  }

  /** Whether a path lies in a group's directory (fetchAhead leaves those alone). */
  #grouped(path: string): boolean {
    const pieces = this.manifest.pieces ?? {};
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) { const dir = parts.slice(0, i).join("/"); if (Object.hasOwn(pieces, dir) && pieces[dir]!.group) return true; }
    return false;
  }

  /** A blob's URL fetched at the lowest priority and its body read and let go (fetchAhead), until `signal` or its time is up. */
  async #passThrough(url: string, wire: number, signal: AbortSignal): Promise<void> {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, AHEAD_TIMEOUT_MS + wire / 128);
    (timer as { unref?: () => void }).unref?.();
    try {
      const res = await this.#o.fetch(url, { priority: "low", signal: abort.signal } as RequestInit);
      const reader = res.ok ? res.body?.getReader() : undefined;
      if (!reader) return;
      while (!(await reader.read()).done) { /* (passing through) */ }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }

  /** How many of the lane's are under way, and readers' own downloads (for tests). */
  get underWay(): { lane: number; readers: number } { return { lane: this.#running, readers: this.#reading }; }

  /**
   * Takes a blob read ahead, or undefined if none is held. One still waiting its turn is taken off the lane and left to
   * the reader, who has it at once as any reader has a blob (counted among readers', at a reader's priority).
   */
  #take(hash: string): Promise<Uint8Array> | undefined {
    const ahead = this.#ahead.get(hash);
    if (!ahead) return undefined;
    const waiting = !ahead.started;
    this.#drop(ahead);
    return waiting ? undefined : ahead.promise;
  }

  /** Lets go of a blob read ahead; one still waiting its turn is passed over by the lane. */
  #drop(ahead: Ahead): void {
    this.#ahead.delete(ahead.ref.hash);
    this.#aheadBytes -= ahead.ref.size;
    ahead.started = true;
  }
}

/** A blob of a start list: what it is, whether it has been started, and what it gives. */
interface Ahead { ref: BlobRef; promise: Promise<Uint8Array>; started: boolean; start(free: () => void): void }

/** A request on the wire: what it gives, whether it is the lane's (quiet), and how it is given up. */
interface Wire { fetching: Promise<Uint8Array>; quiet: boolean; abort: AbortController }
