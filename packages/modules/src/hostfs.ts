// HostFS: the user's own computer as a filing system, mounted at /host. Since 5 Dec 2026
// it is internal: /host lists nothing, and what is in it is reached by the paths it was handed out
// as. Host folders are mounted where the user chooses, by CloudFS (Configure ▸ Storage), on HostTree below.
//
//   /host/dropped/<n>/...   what the user brought in (a drop, a paste, Add from computer): read-only. The page
//                           numbers each set and hands HostFS its File objects, references only: nothing is read
//                           until a program reads, and then only what it reads.
//   /host/downloads/<name>  write-only: a file written and closed here becomes a browser download. Not seekable
//                           (zip and the like then write as to a pipe). It is held, in pieces, until it is closed.
//   /host/print/<name>      the same, but printed: a PDF closed here is printed by the page with the browser's own
//                           print (lpr writes here), the same rule saying whether the page asks first.
//   /host/<name>            a host folder connected here (Chromium's showDirectoryPicker): live, read-only unless
//                           connected for writing, its files read through their handles. The page no longer connects
//                           any here; the tree is what CloudFS mounts host folders with.
//
// The page and HostFS talk over a MessagePort of their own (packages/abi/src/host-files.ts): what comes in comes
// that way, and what goes out goes back that way, the Wimp saying whether the page must ask first (offer-download).
// Nothing here is on any other module's path, and a volume of the user's costs nothing until it is used.
import { err, FsOpenFlags, HOST_DOWNLOAD_MOST, ok, safeName, type Caller, type DesktopWimp, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFsStat, type FsHostFolder, type FsStat, type HostEntry, type HostFilesPort, type Result, type ToHostFs } from "@ossys/abi";
import type { HostServices, ModuleDefinition } from "@ossys/kernel";

/** HostFS's device number (the image is 2, DevFS 3, OPFS 4, ProcFS 5, MemFS volumes 16 and up). */
const DEV = 6n;
/** How long a path into a set not yet heard of waits for it: the page sends the set before it tells anyone its path, by another way. */
const SET_WAIT_MS = 2000;
const WRITING = FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate | FsOpenFlags.append;

/** Something brought in: a directory of them, or a file (a Blob the page handed over). */
type Node = { kind: "dir"; ino: bigint; mtimeNs: bigint; children: Map<string, Node> } | { kind: "file"; ino: bigint; mtimeNs: bigint; blob: Blob };

/** The minimal part of the File System Access API used here (Chromium's handles; in a worker). */
interface Handle { kind: "file" | "directory"; name: string }
interface FileHandle extends Handle { kind: "file"; getFile(): Promise<File>; createWritable(o?: { keepExistingData?: boolean }): Promise<Writable>; move?(to: DirHandle, name: string): Promise<void> }
interface DirHandle extends Handle {
  kind: "directory";
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FileHandle>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirHandle>;
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, FileHandle | DirHandle]>;
}
interface Writable { write(chunk: { type: "write"; position: number; data: Uint8Array } | { type: "truncate"; size: number }): Promise<void>; close(): Promise<void>; abort(): Promise<void> }

interface Folder { name: string; handle: DirHandle; writable: boolean; allowed: boolean; ino: bigint }

/** What the DOM's exceptions from the File System Access API mean as errnos. */
function errnoOf(e: unknown): FsErrno {
  const name = (e as { name?: string } | null)?.name;
  return name === "NotFoundError" ? "noent" : name === "TypeMismatchError" ? "notdir" : name === "NotAllowedError" || name === "SecurityError" ? "access"
    : name === "InvalidModificationError" ? "notempty" : name === "NoModificationAllowedError" ? "busy" : name === "QuotaExceededError" ? "nospc" : "io";
}

const ns = (ms: number) => BigInt(Math.round(ms)) * 1_000_000n;
const statFsOf = (dev: bigint, label: string): Result<FsFsStat, FsErrno> => ok({ fsType: "hostfs", label, dev, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false });
const statFs = () => statFsOf(DEV, "host");

/** Answers every call a descriptor must have with what fits an object that is not a directory, or not a file. */
const notDir = { readDir: () => err<FsErrno>("notdir"), openAt: () => err<FsErrno>("notdir"), statAt: () => err<FsErrno>("notdir"), createDirAt: () => err<FsErrno>("notdir"), unlinkAt: () => err<FsErrno>("notdir"), removeDirAt: () => err<FsErrno>("notdir"), renameAt: () => err<FsErrno>("notdir"), setTimeAt: () => err<FsErrno>("notdir"), setModeAt: () => err<FsErrno>("notdir"), getTerminal: () => err<FsErrno>("notty"), setTerminal: () => err<FsErrno>("notty"), waitReadable: () => ok(true), statFs };

/** A file brought in, or one of a connected folder, open for reading: its bytes are read from the Blob as they are asked for. */
class BlobFile implements FsDescriptorImpl {
  #pos = 0;
  readonly blob: Blob;
  readonly st: FsStat;
  constructor(blob: Blob, st: FsStat) { this.blob = blob; this.st = st; }
  async read(len: number): Promise<Result<Uint8Array, FsErrno>> {
    if (this.#pos >= this.blob.size) return ok(new Uint8Array(0));
    try {
      const out = new Uint8Array(await this.blob.slice(this.#pos, this.#pos + len).arrayBuffer());
      this.#pos += out.length;
      return ok(out);
    } catch (e) { return err(errnoOf(e)); }
  }
  /** As `read`, from `offset`, leaving the position alone. */
  async readAt(offset: bigint, len: number): Promise<Result<Uint8Array, FsErrno>> {
    if (offset >= BigInt(this.blob.size)) return ok(new Uint8Array(0));
    try {
      const at = Number(offset);
      return ok(new Uint8Array(await this.blob.slice(at, at + len).arrayBuffer()));
    } catch (e) { return err(errnoOf(e)); }
  }
  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.blob.size)) + offset;
    if (to < 0n) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }
  stat() { return ok(this.st); }
  write() { return err<FsErrno>("badf"); }
  setSize() { return err<FsErrno>("badf"); }
  statFs() { return statFsOf(this.st.dev, "host"); }
  readDir = notDir.readDir; openAt = notDir.openAt; statAt = notDir.statAt; createDirAt = notDir.createDirAt; unlinkAt = notDir.unlinkAt; removeDirAt = notDir.removeDirAt;
  renameAt = notDir.renameAt; setTimeAt = notDir.setTimeAt; setModeAt = notDir.setModeAt; getTerminal = notDir.getTerminal; setTerminal = notDir.setTerminal; waitReadable = notDir.waitReadable;
}

/** A file of a connected folder open for writing: each write goes to the browser's writable stream at its place, and closing commits it. */
class WritableFile implements FsDescriptorImpl {
  #pos = 0;
  #size: number;
  #append: boolean;
  readonly stream: Writable;
  readonly st: FsStat;
  constructor(stream: Writable, size: number, append: boolean, st: FsStat) { this.stream = stream; this.#size = size; this.#append = append; this.st = st; }
  async write(data: Uint8Array): Promise<Result<number, FsErrno>> {
    if (this.#append) this.#pos = this.#size;
    try { await this.stream.write({ type: "write", position: this.#pos, data }); } catch (e) { return err(errnoOf(e)); }
    this.#pos += data.length;
    this.#size = Math.max(this.#size, this.#pos);
    return ok(data.length);
  }
  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  async writeAt(offset: bigint, data: Uint8Array): Promise<Result<number, FsErrno>> {
    const at = this.#append ? this.#size : Number(offset);
    try { await this.stream.write({ type: "write", position: at, data }); } catch (e) { return err(errnoOf(e)); }
    this.#size = Math.max(this.#size, at + data.length);
    return ok(data.length);
  }
  async setSize(size: bigint): Promise<Result<void, FsErrno>> {
    try { await this.stream.write({ type: "truncate", size: Number(size) }); } catch (e) { return err(errnoOf(e)); }
    this.#size = Number(size);
    return ok(undefined);
  }
  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#size)) + offset;
    if (to < 0n) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }
  stat() { return ok({ ...this.st, size: BigInt(this.#size) }); }
  read() { return err<FsErrno>("badf"); }
  async drop(): Promise<void> { await this.stream.close().catch(() => this.stream.abort().catch(() => {})); }
  statFs() { return statFsOf(this.st.dev, "host"); }
  readDir = notDir.readDir; openAt = notDir.openAt; statAt = notDir.statAt; createDirAt = notDir.createDirAt; unlinkAt = notDir.unlinkAt; removeDirAt = notDir.removeDirAt;
  renameAt = notDir.renameAt; setTimeAt = notDir.setTimeAt; setModeAt = notDir.setModeAt; getTerminal = notDir.getTerminal; setTerminal = notDir.setTerminal; waitReadable = notDir.waitReadable;
}

/** A file being written in /host/downloads: held in pieces, written only from start to end, and a download once its last holder closes it. */
class DownloadFile implements FsDescriptorImpl {
  #pieces: Uint8Array[] = [];
  #size = 0;
  #writer = 0;
  readonly #opened = Date.now();
  readonly name: string;
  readonly ino: bigint;
  readonly done: (file: DownloadFile, blob: Blob, writer: number, since: number) => void | Promise<void>;
  constructor(name: string, ino: bigint, done: (file: DownloadFile, blob: Blob, writer: number, since: number) => void | Promise<void>) { this.name = name; this.ino = ino; this.done = done; }
  get size() { return this.#size; }
  write(data: Uint8Array, caller: Caller): Result<number, FsErrno> {
    if (caller.kind === "process") this.#writer = caller.id;
    if (this.#size + data.length > HOST_DOWNLOAD_MOST) return err("nospc");
    if (data.length) this.#pieces.push(data);
    this.#size += data.length;
    return ok(data.length);
  }
  setSize(size: bigint): Result<void, FsErrno> { return size === BigInt(this.#size) ? ok(undefined) : err("spipe"); }
  seek() { return err<FsErrno>("spipe"); }
  stat() { return ok<FsStat>({ kind: "regular", size: BigInt(this.#size), mtimeNs: ns(Date.now()), mode: 0o200, ino: this.ino, dev: DEV, nlink: 1 }); }
  read() { return err<FsErrno>("badf"); }
  // (The last close waits for this: the writer is kept in its close until the Wimp has looked at it and the processes
  // it came from, which it cannot do once the writer has ended and been reaped: lpr ends at once after its close.)
  drop(): void | Promise<void> {
    const blob = new Blob(this.#pieces as BlobPart[], { type: "application/octet-stream" });
    this.#pieces = [];
    return this.done(this, blob, this.#writer, this.#opened);
  }
  readDir = notDir.readDir; openAt = notDir.openAt; statAt = notDir.statAt; createDirAt = notDir.createDirAt; unlinkAt = notDir.unlinkAt; removeDirAt = notDir.removeDirAt;
  renameAt = notDir.renameAt; setTimeAt = notDir.setTimeAt; setModeAt = notDir.setModeAt; getTerminal = notDir.getTerminal; setTerminal = notDir.setTerminal; waitReadable = notDir.waitReadable; statFs = notDir.statFs;
}

/** Where a path leads within /host. */
type Place =
  | { at: "root" } | { at: "dropped" } | { at: "set"; node: Node } | { at: "downloads"; dir: Outbox } | { at: "download"; dir: Outbox; name: string }
  | { at: "folder"; folder: Folder; handle: FileHandle | DirHandle; parent: DirHandle | null; name: string; path: string };

/** The two directories whose files go out when closed: as downloads, or to be printed. */
type Outbox = "downloads" | "print";
const OUTBOXES = new Set<string>(["downloads", "print"]);

/** What a download (or, with `print`, a job to print) is, as the page is told of it: for tests (and for a host with no page), whatever is given in its place. */
export type DownloadSink = (name: string, blob: Blob, writer: number, since: number, print?: boolean) => void | Promise<void>;

/**
 * The tree under /host. One of these is the filing system; its directories are views of it at a path. CloudFS makes
 * another for a folder of the computer as /home: of a device of its own, its
 * root that folder (`floor` 1: a path from there never climbs to the tree's top).
 */
export class HostTree {
  readonly sets = new Map<number, Node>();
  readonly folders = new Map<string, Folder>();
  /** Files being written in /host/downloads and /host/print, by "<directory>/<name>". */
  readonly writing = new Map<string, DownloadFile>();
  #ino = 16n;
  /** Each path's inode, kept so that a file has the same number each time it is looked at. */
  readonly #inos = new Map<string, bigint>();
  /** Modes set in a connected folder, by its path: for the session only, as the browser keeps none (so chmod works, as venv and pip need). */
  readonly #modes = new Map<string, number>();
  #arrived: (() => void)[] = [];
  readonly booted = ns(Date.now());

  readonly downloaded: DownloadSink;
  readonly dev: bigint;
  readonly floor: number;
  readonly label: string;
  constructor(downloaded: DownloadSink, o: { dev?: bigint; floor?: number; label?: string } = {}) {
    this.downloaded = downloaded;
    this.dev = o.dev ?? DEV;
    this.floor = o.floor ?? 0;
    this.label = o.label ?? "host";
  }

  ino(key: string): bigint {
    let n = this.#inos.get(key);
    if (n === undefined) this.#inos.set(key, (n = this.#ino++));
    return n;
  }

  /** Takes what the page says. */
  receive(m: ToHostFs): void {
    if (m.op === "add") this.add(m.n, m.entries);
    else if (m.op === "connect") {
      const name = safeName(m.name);
      this.folders.set(name, { name, handle: m.handle as DirHandle, writable: m.writable, allowed: m.allowed, ino: this.ino(`/${name}`) });
    } else if (m.op === "disconnect") this.folders.delete(m.name);
  }

  /** A set brought in, as /host/dropped/<n>: its entries, each made a file or directory (with the directories on the way). */
  add(n: number, entries: HostEntry[]): void {
    const now = ns(Date.now());
    const top: Node = { kind: "dir", ino: this.ino(`dropped/${n}`), mtimeNs: now, children: new Map() };
    for (const e of entries) {
      const parts = e.path.split("/").filter((p) => p !== "" && p !== "." && p !== "..").map(safeName);
      if (parts.length === 0) continue;
      let dir = top as Extract<Node, { kind: "dir" }>;
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1, key = `dropped/${n}/${parts.slice(0, i + 1).join("/")}`;
        let next = dir.children.get(part);
        if (last && e.file) { dir.children.set(part, { kind: "file", ino: this.ino(key), mtimeNs: e.mtimeMs !== undefined ? ns(e.mtimeMs) : (e.file as File).lastModified ? ns((e.file as File).lastModified) : now, blob: e.file }); break; }
        if (!next || next.kind !== "dir") dir.children.set(part, (next = { kind: "dir", ino: this.ino(key), mtimeNs: now, children: new Map() }));
        dir = next;
      }
    }
    this.sets.set(n, top);
    for (const wake of this.#arrived.splice(0)) wake();
  }

  /** The set numbered `n`, waiting a little for it if it has not arrived (the page sends it before telling its path to anyone). */
  async set(n: number): Promise<Node | null> {
    const deadline = Date.now() + SET_WAIT_MS;
    while (!this.sets.has(n) && Date.now() < deadline) {
      await new Promise<void>((wake) => {
        const t = setTimeout(wake, deadline - Date.now());
        this.#arrived.push(() => { clearTimeout(t); wake(); });
      });
    }
    return this.sets.get(n) ?? null;
  }

  /** Where `parts` (from /host) lead: a place, or why not. */
  async find(parts: string[]): Promise<Result<Place, FsErrno>> {
    if (parts.length === 0) return ok({ at: "root" });
    const [first, ...rest] = parts as [string, ...string[]];
    if (first === "dropped") {
      if (rest.length === 0) return ok({ at: "dropped" });
      if (!/^[1-9][0-9]{0,8}$/.test(rest[0]!)) return err("noent");
      let node = await this.set(Number(rest[0]));
      for (const part of rest.slice(1)) {
        if (!node) break;
        node = node.kind === "dir" ? node.children.get(part) ?? null : null;
      }
      return node ? ok({ at: "set", node }) : err("noent");
    }
    if (OUTBOXES.has(first)) {
      const dir = first as Outbox;
      if (rest.length === 0) return ok({ at: "downloads", dir });
      return rest.length === 1 && this.writing.has(`${dir}/${rest[0]!}`) ? ok({ at: "download", dir, name: rest[0]! }) : err("noent");
    }
    const folder = this.folders.get(first);
    if (!folder) return err("noent");
    let handle: FileHandle | DirHandle = folder.handle, parent: DirHandle | null = null;
    try {
      for (const part of rest) {
        if (handle.kind !== "directory") return err("notdir");
        parent = handle;
        handle = await handle.getDirectoryHandle(part).catch(async (e: unknown) => {
          if ((e as { name?: string }).name === "TypeMismatchError") return handle.kind === "directory" ? await handle.getFileHandle(part) : Promise.reject(e);
          throw e;
        });
      }
    } catch (e) { return err(errnoOf(e)); }
    return ok({ at: "folder", folder, handle, parent, name: rest.at(-1) ?? first, path: [first, ...rest].join("/") });
  }

  async stat(place: Place): Promise<Result<FsStat, FsErrno>> {
    const dir = (ino: bigint, mode: number, mtimeNs = this.booted): FsStat => ({ kind: "directory", size: 0n, mtimeNs, mode, ino, dev: this.dev, nlink: 1 });
    switch (place.at) {
      case "root": return ok(dir(1n, 0o755));
      case "dropped": return ok(dir(2n, 0o555));
      case "downloads": return ok(dir(place.dir === "print" ? 4n : 3n, 0o755));
      case "set": {
        const n = place.node;
        // (Nothing brought in is executable, and nothing of it can be changed.)
        return ok(n.kind === "dir" ? dir(n.ino, 0o555, n.mtimeNs) : { kind: "regular", size: BigInt(n.blob.size), mtimeNs: n.mtimeNs, mode: 0o444, ino: n.ino, dev: this.dev, nlink: 1 });
      }
      case "download": {
        const w = this.writing.get(`${place.dir}/${place.name}`);
        return w ? w.stat() : err("noent");
      }
      case "folder": {
        const write = place.folder.writable ? 0o200 : 0, set = this.#modes.get(place.path);
        if (place.handle.kind === "directory") return ok(dir(this.ino(place.path), set ?? 0o555 | write, this.booted));
        try {
          const f = await place.handle.getFile();
          return ok({ kind: "regular", size: BigInt(f.size), mtimeNs: ns(f.lastModified), mode: set ?? 0o444 | write, ino: this.ino(place.path), dev: this.dev, nlink: 1 });
        } catch (e) { return err(errnoOf(e)); }
      }
    }
  }

  async list(place: Place): Promise<Result<FsDirEntry[], FsErrno>> {
    switch (place.at) {
      // (dropped and downloads are reached by path alone: what programs were handed, and where the Filer's Download writes.
      // Nobody browses them.)
      case "root": return ok([...this.folders.values()].map((f) => ({ name: f.name, kind: "directory" as const, ino: f.ino })));
      case "dropped": return ok([...this.sets.entries()].sort((a, b) => a[0] - b[0]).map(([n, node]) => ({ name: String(n), kind: "directory" as const, ino: node.ino })));
      case "downloads": return ok([...this.writing.entries()].filter(([k]) => k.startsWith(`${place.dir}/`)).map(([, w]) => ({ name: w.name, kind: "regular" as const, ino: w.ino })));
      case "set": return place.node.kind === "dir" ? ok([...place.node.children.entries()].map(([name, n]) => ({ name, kind: n.kind === "dir" ? "directory" as const : "regular" as const, ino: n.ino }))) : err("notdir");
      case "download": return err("notdir");
      case "folder": {
        if (place.handle.kind !== "directory") return err("notdir");
        const out: FsDirEntry[] = [];
        try {
          for await (const [name, h] of place.handle.entries()) out.push({ name, kind: h.kind === "directory" ? "directory" : "regular", ino: this.ino(`${place.path}/${name}`) });
        } catch (e) { return err(errnoOf(e)); }
        return ok(out);
      }
    }
  }

  /** The folder-relative parent and name of a path in a connected folder that may not exist yet. */
  async #parentOf(parts: string[]): Promise<Result<{ folder: Folder; dir: DirHandle; name: string; path: string }, FsErrno>> {
    if (parts.length < 2) return err(parts.length === 0 || parts[0] === "dropped" || OUTBOXES.has(parts[0]!) ? "rofs" : "perm");
    const up = await this.find(parts.slice(0, -1));
    if (!up.ok) return up;
    if (up.value.at !== "folder") return err(up.value.at === "downloads" ? "perm" : "rofs");
    if (up.value.handle.kind !== "directory") return err("notdir");
    if (!up.value.folder.writable) return err("rofs");
    return ok({ folder: up.value.folder, dir: up.value.handle, name: parts.at(-1)!, path: parts.join("/") });
  }

  async open(parts: string[], flags: number, mode = 0o644): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const found = await this.find(parts);
    if (!found.ok && found.error !== "noent") return found;
    const place = found.ok ? found.value : null;
    const writing = (flags & WRITING) !== 0;
    // In /host/downloads or /host/print: a new file, written from start to end.
    if (parts.length === 2 && OUTBOXES.has(parts[0]!)) {
      const name = parts[1]!, key = `${parts[0]}/${name}`;
      if (flags & FsOpenFlags.directory) return err("notdir");
      if (!writing) return err(this.writing.has(key) ? "access" : "noent");
      if (this.writing.has(key)) return err("busy");
      const file = new DownloadFile(name, this.ino(key), (w, blob, writer, since) => {
        if (this.writing.get(key) === w) this.writing.delete(key);
        return this.downloaded(name, blob, writer, since, parts[0] === "print");
      });
      this.writing.set(key, file);
      return ok(file);
    }
    if (!place) {
      if (!(flags & FsOpenFlags.create)) return err("noent");
      const up = await this.#parentOf(parts);
      if (!up.ok) return up;
      try {
        const fh = await up.value.dir.getFileHandle(up.value.name, { create: true });
        const stream = await fh.createWritable({ keepExistingData: false });
        this.#modes.set(up.value.path, mode & 0o7777 || 0o644);
        return ok(new WritableFile(stream, 0, (flags & FsOpenFlags.append) !== 0, { kind: "regular", size: 0n, mtimeNs: ns(Date.now()), mode: mode & 0o7777 || 0o644, ino: this.ino(up.value.path), dev: this.dev, nlink: 1 }));
      } catch (e) { return err(errnoOf(e)); }
    }
    if ((flags & FsOpenFlags.create) && (flags & FsOpenFlags.exclusive)) return err("exist");
    const st = await this.stat(place);
    if (!st.ok) return st;
    if (st.value.kind === "directory") return writing ? err("isdir") : ok(new HostDir(this, parts));
    if (flags & FsOpenFlags.directory) return err("notdir");
    if (place.at === "set" && place.node.kind === "file") return writing ? err("rofs") : ok(new BlobFile(place.node.blob, st.value));
    if (place.at === "folder" && place.handle.kind === "file") {
      try {
        if (!writing) return ok(new BlobFile(await place.handle.getFile(), st.value));
        if (!place.folder.writable) return err("rofs");
        const keep = !(flags & FsOpenFlags.truncate);
        const stream = await place.handle.createWritable({ keepExistingData: keep });
        return ok(new WritableFile(stream, keep ? Number(st.value.size) : 0, (flags & FsOpenFlags.append) !== 0, st.value));
      } catch (e) { return err(errnoOf(e)); }
    }
    return err("noent");
  }

  async mkdir(parts: string[], mode = 0o755): Promise<Result<void, FsErrno>> {
    if ((await this.find(parts)).ok) return err("exist");
    const up = await this.#parentOf(parts);
    if (!up.ok) return up;
    try { await up.value.dir.getDirectoryHandle(up.value.name, { create: true }); } catch (e) { return err(errnoOf(e)); }
    this.#modes.set(up.value.path, mode & 0o7777 || 0o755);
    return ok(undefined);
  }

  /** chmod in a connected folder (for the session: `#modes`). */
  async setMode(parts: string[], mode: number): Promise<Result<void, FsErrno>> {
    const found = await this.find(parts);
    if (!found.ok) return found;
    if (found.value.at !== "folder") return err(found.value.at === "download" ? "perm" : "rofs");
    if (!found.value.folder.writable) return err("rofs");
    this.#modes.set(found.value.path, mode & 0o7777);
    return ok(undefined);
  }

  /** Forgets the modes set at `path` and under it (removed), or moves them to `to` (renamed). */
  #moveModes(path: string, to: string | null): void {
    for (const [k, m] of [...this.#modes]) {
      if (k !== path && !k.startsWith(`${path}/`)) continue;
      this.#modes.delete(k);
      if (to !== null) this.#modes.set(to + k.slice(path.length), m);
    }
  }

  async remove(parts: string[], directory: boolean): Promise<Result<void, FsErrno>> {
    const found = await this.find(parts);
    if (!found.ok) return found;
    const place = found.value;
    if (place.at !== "folder" || !place.parent) return err(place.at === "download" ? "noent" : place.at === "folder" ? "busy" : "rofs");
    if (!place.folder.writable) return err("rofs");
    if (directory !== (place.handle.kind === "directory")) return err(directory ? "notdir" : "isdir");
    try { await place.parent.removeEntry(place.name); } catch (e) { return err(errnoOf(e)); }
    this.#moveModes(place.path, null);
    return ok(undefined);
  }

  /** A rename within one connected folder, where the browser can move a file; otherwise `xdev`, which has mv copy instead. */
  async rename(from: string[], to: string[]): Promise<Result<void, FsErrno>> {
    const src = await this.find(from);
    if (!src.ok) return src;
    if (src.value.at !== "folder") return err(src.value.at === "set" || src.value.at === "dropped" || src.value.at === "root" ? "rofs" : "xdev");
    const up = await this.#parentOf(to);
    if (!up.ok) return up;
    const handle = src.value.handle;
    if (up.value.folder !== src.value.folder || handle.kind !== "file" || typeof handle.move !== "function") return err("xdev");
    try { await handle.move(up.value.dir, up.value.name); } catch { return err("xdev"); }
    this.#moveModes(src.value.path, up.value.path);
    return ok(undefined);
  }

  /** The connected folders, for ossys:fs/host. */
  folderList(): FsHostFolder[] { return [...this.folders.values()].map((f) => ({ name: f.name, writable: f.writable, allowed: f.allowed })); }
}

/** A directory of /host: a view of the tree at a path. Every call finds its way from the top again, so a directory open while its folder is disconnected answers that it is gone. */
export class HostDir implements FsDescriptorImpl {
  readonly tree: HostTree;
  readonly parts: string[];
  constructor(tree: HostTree, parts: string[]) { this.tree = tree; this.parts = parts; }
  /** `path` from this directory, as parts from /host; null if it climbs above /host. */
  #at(path: string): string[] | null {
    const parts = [...this.parts];
    for (const p of path.split("/")) {
      if (p === "..") { if (parts.length <= this.tree.floor) return null; parts.pop(); } else if (p !== "" && p !== ".") parts.push(p);
    }
    return parts;
  }
  async openAt(path: string, flags: number, mode?: number): Promise<Result<FsDescriptorImpl | FsDescriptor, FsErrno>> {
    const parts = this.#at(path);
    return parts ? this.tree.open(parts, flags, mode) : err("noent");
  }
  async statAt(path: string): Promise<Result<FsStat, FsErrno>> {
    const parts = this.#at(path);
    if (!parts) return err("noent");
    const found = await this.tree.find(parts);
    return found.ok ? this.tree.stat(found.value) : found;
  }
  async stat(): Promise<Result<FsStat, FsErrno>> { return this.statAt("."); }
  async readDir(): Promise<Result<FsDirEntry[], FsErrno>> {
    const found = await this.tree.find(this.parts);
    return found.ok ? this.tree.list(found.value) : found;
  }
  async createDirAt(path: string, mode?: number): Promise<Result<void, FsErrno>> { const p = this.#at(path); return p ? this.tree.mkdir(p, mode) : err("noent"); }
  async unlinkAt(path: string): Promise<Result<void, FsErrno>> { const p = this.#at(path); return p ? this.tree.remove(p, false) : err("noent"); }
  async removeDirAt(path: string): Promise<Result<void, FsErrno>> { const p = this.#at(path); return p ? this.tree.remove(p, true) : err("noent"); }
  async renameAt(from: string, to: string): Promise<Result<void, FsErrno>> {
    const a = this.#at(from), b = this.#at(to);
    return a && b ? this.tree.rename(a, b) : err("noent");
  }
  // (Times are the computer's own: what the browser does not let a page change. Modes are kept for the session.)
  async setTimeAt(path: string): Promise<Result<void, FsErrno>> { const r = await this.statAt(path); return r.ok ? err("perm") : r; }
  async setModeAt(path: string, mode: number): Promise<Result<void, FsErrno>> { const p = this.#at(path); return p ? this.tree.setMode(p, mode) : err("noent"); }
  statFs() { return statFsOf(this.tree.dev, this.tree.label); }
  read() { return err<FsErrno>("isdir"); }
  write() { return err<FsErrno>("isdir"); }
  seek() { return err<FsErrno>("isdir"); }
  setSize() { return err<FsErrno>("isdir"); }
  waitReadable() { return ok(true); }
  getTerminal() { return err<FsErrno>("notty"); }
  setTerminal() { return err<FsErrno>("notty"); }
}

export default {
  manifest: {
    // In a worker of its own: the user's files are read there, by the browser, and nothing in it can hold up the kernel.
    title: "HostFS", version: "0.1.9", kind: "js", entry: "modules/hostfs", isolation: "worker",
    exports: ["ossys:fs/host@0.1.0"], imports: ["ossys:fs/fileswitch@0.3"], optional: ["ossys:desktop/wimp@0.19"],
  },
  async init(ctx) {
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    // The page's end, as this module's worker has it (absent in a test that gives none, and wherever there is no page).
    const port = (ctx.host as HostServices & { files?: HostFilesPort }).files ?? null;
    let wimp: Promise<DesktopWimp | null> | null = null;
    let token = 0;
    const tree = new HostTree((name, blob, writer, since, print) => {
      if (!port) return;
      const t = ++token;
      port.post({ op: print ? "print" : "download", token: t, name, blob });
      // The Wimp says whether the user acted on the writer just now; if not, the page asks before saving. The writer's
      // close waits for it (a second at most), so that the writer is still there when the Wimp looks at it.
      wimp ??= (ctx.lookup("ossys:desktop/wimp@0.19") as Promise<DesktopWimp>).catch(() => null);
      const offered = wimp.then((w) => w?.offerDownloadAsync(name, t, writer, BigInt(since))).then(() => {}, (e: unknown) => ctx.log(`a download was not offered: ${String(e)}`, 4));
      return Promise.race([offered, new Promise<void>((done) => setTimeout(done, 1000))]);
    });
    // A file dragged out of a viewer: read whole, if it is small enough, for the page to make a URL of before the drag starts.
    const readOut = async (path: string, most: number): Promise<Blob | null> => {
      const root = await fileswitch.rootAsync();
      if (!root.ok) return null;
      try {
        const file = await root.value.openAtAsync(path.replace(/^\/+/, ""), FsOpenFlags.read, 0);
        if (!file.ok) return null;
        try {
          const st = await file.value.statAsync();
          // (Only a regular file its owner may read: what the user could copy out with Download.)
          if (!st.ok || st.value.kind !== "regular" || st.value.size > BigInt(most) || (st.value.mode & 0o400) === 0) return null;
          const pieces: Uint8Array[] = [];
          for (let got = 0; got <= most;) {
            // (Less than the mebibyte a call's answer may be, its header included.)
            const r = await file.value.readAsync(1 << 19);
            if (!r.ok) return null;
            if (r.value.length === 0) return new Blob(pieces as BlobPart[], { type: "application/octet-stream" });
            pieces.push(r.value);
            got += r.value.length;
          }
          return null;
        } finally { await file.value.dropAsync().catch(() => {}); }
      } finally { await root.value.dropAsync().catch(() => {}); }
    };
    if (port) port.onMessage = (m) => {
      if (m.op !== "read-out") return tree.receive(m);
      void readOut(m.path, m.most).catch(() => null).then((blob) => port.post({ op: "read-out", token: m.token, blob }));
    };
    const offered = await fileswitch.registerAsync("hostfs", new HostDir(tree, []) as never);
    if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    return {
      exports: {
        "ossys:fs/host@0.1.0": {
          list: () => tree.folderList(),
          disconnect: (name) => {
            if (!tree.folders.has(name)) return false;
            tree.folders.delete(name);
            port?.post({ op: "disconnected", name });
            return true;
          },
        },
      },
      async final() { await fileswitch.unregisterAsync("hostfs"); },
    };
  },
} satisfies ModuleDefinition;
