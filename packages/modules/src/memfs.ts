// MemFS: filing systems held in memory. Contents are lost on reload.
//
// Its argument is a list of names; each becomes a separate, empty filing system registered
// with FileSwitch under that name ("tmpfs ramfs" gives two). /tmp and /home are both MemFS,
// as different volumes. A name may carry a size limit, "ramfs=1g tmpfs=256m" (bytes, or a
// number with k, m or g; 1 GiB if none is given). The limit is enforced: a write that would
// take the volume's files past it is cut short, and then gets ENOSPC. The limit, not the browser
// running out of memory, is the guard (a tab whose memory runs out is often ended before an
// allocation can fail).
//
// A file is held in one array, which doubles as it grows, until it would pass 64 MiB or a write or
// truncation would leave a hole of 64 KiB or more past its end: then it is held in chunks of 64 KiB,
// only those that something was written to being there (a hole reads as zeros and holds nothing, as
// on Linux's tmpfs), until it is truncated to nothing. A chunked file counts against the volume by
// the chunks it holds, a file in one array by its size. `data-at` says where its data and its holes are,
// and `punch-hole` lets go of the chunks in a range.
//
// It keeps symbolic links (the target as text) and hard links (a node with more than one name;
// it counts them), but follows neither: a path that goes through a link fails with `link`, and
// FileSwitch, which sees across mounts, follows it.
//
// Anything may be watched (`watch-at`): a node that is watched holds its watches, and each change
// is told to the watches on what changed and on the directory holding its name, as Linux's inotify
// tells them. A volume nobody watches pays one
// test of a number for it per change.
import { GUEST_LINK_MODE, madeWith, plainTarget } from "./guestlinks.ts";
import { err, FsChangeKinds as K, FsOpenFlags, ok, type Caller, type FsDescriptorImpl, type FsFileType, type FsFsStat, type FsDirEntry, type FsErrno, type FsExtent, type FsLinkFound, type FsStat, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";
import { ChangeQueue, NotAFile } from "./watches.ts";

/**
 * What every node has: when it was made (`btime`), last read (`atime`, kept as Linux's relatime
 * keeps it: a read moves it only when it is not later than the last change) and its details last
 * changed (`ctime`: its contents, mode, times, names; not its owner, which nothing here is told of),
 * and the watches on it, while it has any.
 */
interface Watched { atime: bigint; btime: bigint; ctime: bigint; watches?: MemWatch[] }
/** `links`: how many names it has (hard links). A file with none is gone but for those who still have it open (`opens`). */
/** `chunks`: what a large or sparse file holds instead of `data`, by chunk number (those never written to are not there). */
interface FileNode extends Watched { kind: "regular"; ino: bigint; mode: number; mtime: bigint; data: Uint8Array; chunks: Map<number, Uint8Array> | undefined; size: number; links: number; opens: number }
interface DirNode extends Watched { kind: "directory"; ino: bigint; mode: number; mtime: bigint; entries: Map<string, Node> }
/** The name a Unix-domain socket is bound to, or a named pipe's: nothing but a name with an inode (the Net module keeps the socket, FileSwitch the pipe, by this inode). */
interface SocketNode extends Watched { kind: "socket" | "fifo"; ino: bigint; mode: number; mtime: bigint; links: number }
/** A symbolic link: the text it holds, which nothing here looks at. */
interface LinkNode extends Watched { kind: "symlink"; ino: bigint; mode: number; mtime: bigint; target: string; links: number }
type Node = FileNode | DirNode | SocketNode | LinkNode;

const now = () => BigInt(Date.now()) * 1_000_000n;
/**
 * How far into a file a position may go, and so how large a file may be: as far as a position is
 * an exact number (8 PiB). What it holds is bounded by the volume's limit (past that, a write is `nospc`).
 */
const MAX_FILE = Number.MAX_SAFE_INTEGER;
const MAX_OFFSET = BigInt(MAX_FILE);
const BLOCK = 4096;
/** How much a volume holds when no limit is given. */
const DEFAULT_LIMIT = 1024 * 1024 * 1024;
/** A chunked file's chunk, and the largest file held in one array. */
const CHUNK = 64 * 1024, FLAT_MAX = 64 * 1024 * 1024;

/**
 * Volumes made so far. Programs are told every file's device number as 0 (a stat has none), so
 * two files are "the same file" to them when their inode numbers match: each volume therefore
 * numbers its inodes in a range of its own, and /tmp's first directory is not /home's first.
 * (git, for one, compares inodes to see that two paths name one directory.)
 */
let volumes = 0n;

/** A size as given to a mount: bytes, or a number with k, m or g. */
export function parseSize(spec: string, text: string): number {
  const m = /^(\d+)([kmg]?)$/i.exec(text);
  if (!m) throw new Error(`MemFS: bad size in '${spec}' (write bytes, or a number with k, m or g)`);
  return Number(m[1]) * ({ "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase()] ?? 1);
}

export class MemFs {
  readonly #number: bigint;
  #ino: bigint;
  readonly root: DirNode;
  /** The device number programs see for files here: 16 and up (devfs, httpfs and the rest are lower). */
  readonly dev: bigint;
  /** What the volume may hold, in bytes: writes that would pass it get `nospc`. */
  readonly limit: number;
  readonly label: string;
  /** Bytes the files here hold (their sizes; a file removed while still open no longer counts). */
  used = 0;
  /** How many watches there are on this volume: while there are none, nothing is told. */
  watching = 0;
  /** Pairs the two halves of a rename. */
  #cookie = 0;
  /** A chunk's size, the largest file held in one array, and how a chunk is made (options, so tests can be small and run out of memory). */
  readonly chunk: number;
  readonly flatMax: number;
  readonly allocate: (bytes: number) => Uint8Array;

  /**
   * `number`: the volume's own, given by a module that makes volumes in a worker of its own (CloudFS's memory
   * folders), whose count would otherwise start again at 1 and so meet MemFS's own volumes' devices and inodes.
   */
  constructor(label: string, limit: number, number?: bigint, options: { chunk?: number; flatMax?: number; allocate?: (bytes: number) => Uint8Array } = {}) {
    this.chunk = options.chunk ?? CHUNK;
    this.flatMax = options.flatMax ?? FLAT_MAX;
    this.allocate = options.allocate ?? ((bytes) => new Uint8Array(bytes));
    this.#number = number ?? ++volumes;
    this.#ino = this.#number << 32n;
    this.dev = 15n + this.#number;
    this.label = label;
    this.limit = Math.ceil(limit / BLOCK) * BLOCK;
    this.root = this.dir(0o755);
  }

  /** Makes room for a file to grow by `n` bytes, or fails; returns how many bytes may be added (up to n). */
  room(n: number): number { return Math.max(0, Math.min(n, this.limit - this.used)); }

  dir(mode: number): DirNode { const t = now(); return { kind: "directory", ino: this.#ino++, mode, mtime: t, atime: t, btime: t, ctime: t, entries: new Map() }; }
  file(mode: number): FileNode { const t = now(); return { kind: "regular", ino: this.#ino++, mode, mtime: t, atime: t, btime: t, ctime: t, data: new Uint8Array(0), chunks: undefined, size: 0, links: 1, opens: 0 }; }
  socket(mode: number, kind: "socket" | "fifo" = "socket"): SocketNode { const t = now(); return { kind, ino: this.#ino++, mode, mtime: t, atime: t, btime: t, ctime: t, links: 1 }; }
  symlink(target: string): LinkNode { const t = now(); return { kind: "symlink", ino: this.#ino++, mode: madeWith(target) ? GUEST_LINK_MODE : 0o777, mtime: t, atime: t, btime: t, ctime: t, target, links: 1 }; }

  /** What a file counts against the volume: its size, or the chunks it holds. */
  held(n: FileNode): number { return n.chunks === undefined ? n.size : n.chunks.size * this.chunk; }

  /** Holds a file in chunks from now on, its bytes copied into them, but for those `hole` names, which are zeros. False if memory ran out (it is left as it was). */
  chunked(n: FileNode, hole?: (chunk: number) => boolean): boolean {
    const chunks = new Map<number, Uint8Array>();
    try {
      for (let at = 0; at < n.size; at += this.chunk) {
        if (hole?.(at / this.chunk)) continue;
        const c = this.allocate(this.chunk);
        c.set(n.data.subarray(at, Math.min(n.size, at + this.chunk)));
        chunks.set(at / this.chunk, c);
      }
    } catch {
      return false;
    }
    if (n.links > 0) this.used += chunks.size * this.chunk - n.size;
    n.chunks = chunks;
    n.data = new Uint8Array(0);
    return true;
  }

  /** One name fewer for a node: a file's bytes stop counting against the volume once it has none. */
  unname(n: Node, t = now()): void {
    if (n.kind === "directory") return;
    n.links -= 1;
    n.ctime = t;
    if (n.kind === "regular" && n.links === 0) this.used -= this.held(n);
    if (this.watching) { tell(n, K.attrib); if (n.links === 0 && (n.kind !== "regular" || n.opens === 0)) this.gone(n); }
  }

  /** A change to `node`, whose name in `parent` is `name` (if known): told to the watches on both (only called while something is watched). */
  told(node: Node, kinds: number, parent?: DirNode, name?: string): void {
    tell(node, kinds);
    if (parent && name) tell(parent, kinds, name, node.kind === "directory");
  }

  /** What `node` watches end: it has gone. */
  gone(node: Node): void {
    tell(node, K.deleteSelf);
    for (const w of node.watches ?? []) w.ended();
  }

  /** A rename's two halves, with one cookie, and the move told to what moved. */
  moved(node: Node, from: DirNode, oldName: string, to: DirNode, newName: string): void {
    const cookie = this.#cookie = (this.#cookie + 1) >>> 0 || 1;
    const dir = node.kind === "directory";
    tell(from, K.movedFrom, oldName, dir, cookie);
    tell(to, K.movedTo, newName, dir, cookie);
    tell(node, K.moveSelf);
  }
}

/** Tells the watches on `node` (those that asked for one of `kinds`; `ignored` is always told). */
function tell(node: Node, kinds: number, name = "", isDir = false, cookie = 0): void {
  if (!node.watches) return;
  for (const w of node.watches) if (w.kinds & kinds) w.queue.push({ watch: 0, kinds: kinds | 0, cookie, name, isDir: isDir || (name === "" && node.kind === "directory") });
}

/**
 * A watch on one node. It ends when its last handle goes, or when the node has gone (then it says
 * `ignored`, and what it has queued can still be taken).
 */
class MemWatch extends NotAFile implements FsDescriptorImpl {
  readonly queue = new ChangeQueue();
  readonly #fs: MemFs;
  #node: Node | null;
  readonly kinds: number;

  constructor(fs: MemFs, node: Node, kinds: number) {
    super();
    this.#fs = fs;
    this.#node = node;
    this.kinds = kinds | K.ignored;
    (node.watches ??= []).push(this);
    fs.watching += 1;
  }

  /** It watches nothing any more. */
  #detach(): void {
    const n = this.#node;
    if (!n) return;
    this.#node = null;
    this.#fs.watching -= 1;
    const i = n.watches!.indexOf(this);
    n.watches!.splice(i, 1);
    if (n.watches!.length === 0) delete n.watches;
  }

  /** What it watched has gone. */
  ended(): void {
    this.queue.push({ watch: 0, kinds: K.ignored, cookie: 0, name: "", isDir: false });
    this.queue.end();
    queueMicrotask(() => this.#detach()); // (not while the node's list is being gone through)
  }

  takeChanges(room: number, wait: boolean, caller: Caller) { return this.queue.take(room, wait, caller); }
  poll(want: number, timeoutMs: number, caller: Caller) { return this.queue.poll(want, timeoutMs, caller); }
  waitReadable() { return ok(true); }
  drop(): void { this.#detach(); this.queue.end(); }
}

const utf8 = new TextEncoder();
const sizeOf = (n: Node): bigint => (n.kind === "regular" ? BigInt(n.size) : n.kind === "symlink" ? BigInt(utf8.encode(plainTarget(n.target)).length) : 0n);
// (An access or change time the same as the last change is told as none, and so are the blocks of a file in one array, worked out from its size: that costs nothing to carry.)
const stat = (n: Node, fs: MemFs): FsStat => ({
  kind: n.kind, size: sizeOf(n), mtimeNs: n.mtime, mode: n.mode, ino: n.ino, dev: fs.dev, nlink: n.kind === "directory" ? 1 : n.links,
  atimeNs: n.atime === n.mtime ? undefined : n.atime, btimeNs: n.btime, ctimeNs: n.ctime === n.mtime ? undefined : n.ctime,
  blocks: n.kind === "regular" && n.chunks !== undefined ? BigInt(Math.ceil(n.chunks.size * fs.chunk / 512)) : undefined,
});

/** What a chunked file holds from `at` to `end`: one chunk's piece is one copy, a hole zeros. */
function readChunks(chunks: Map<number, Uint8Array>, chunk: number, at: number, end: number): Uint8Array {
  if (end <= at) return new Uint8Array(0);
  const i = Math.floor(at / chunk), off = at - i * chunk;
  if (end - at <= chunk - off) return chunks.get(i)?.slice(off, off + end - at) ?? new Uint8Array(end - at);
  const out = new Uint8Array(end - at);
  for (let p = at; p < end;) {
    const j = Math.floor(p / chunk), o = p - j * chunk, k = Math.min(chunk - o, end - p);
    const c = chunks.get(j);
    if (c) out.set(c.subarray(o, o + k), p - at);
    p += k;
  }
  return out;
}

/** Whether bytes are all zeros. */
function blank(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

/** The owner's bits (there is one user, who owns every file): search (x) to look up a name in a directory; write and search to change its names. */
const SEARCH = 0o100, CHANGE = 0o300;
/** `access` unless the directory's names may be changed: made, removed or renamed. */
const changeable = (dir: DirNode): boolean => (dir.mode & CHANGE) === CHANGE;

/**
 * Walks `path` from `base`. Returns the directory holding the last component, and its name ("" for
 * `base` itself). A symbolic link before the last component is `link`: it is not followed here.
 * Looking a name up in a directory needs its search bit (`access`).
 * With `found`, the first link met anywhere (the last component included) is returned instead.
 */
function walk(base: DirNode, path: string, found?: (link: FsLinkFound) => void): Result<{ parent: DirNode; name: string; node: Node | undefined }, FsErrno> {
  if (path.startsWith("/")) return err("perm");
  const stack: DirNode[] = [base];
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  for (const [i, part] of parts.entries()) {
    const here = stack[stack.length - 1]!;
    if (!(here.mode & SEARCH)) return err("access");
    if (part === "..") {
      // A descriptor is a capability for its own subtree: paths may not climb out of it.
      if (stack.length === 1) return err("perm");
      stack.pop();
      continue;
    }
    const next = here.entries.get(part);
    if (next?.kind === "symlink" && found) { found({ at: i + 1, target: next.target }); return err("link"); }
    if (i === parts.length - 1) return ok({ parent: here, name: part, node: next });
    if (!next) return err("noent");
    if (next.kind === "symlink") return err("link");
    if (next.kind !== "directory") return err("notdir");
    stack.push(next);
  }
  const here = stack[stack.length - 1]!;
  return ok({ parent: stack[stack.length - 2] ?? here, name: "", node: here });
}

export class MemDescriptor implements FsDescriptorImpl {
  readonly #fs: MemFs;
  readonly #node: Node;
  readonly #flags: number;
  /** The directory and name it was opened by, for the watches on that directory. */
  readonly #parent: DirNode | undefined;
  readonly #name: string;
  #pos = 0;

  constructor(fs: MemFs, node: Node, flags: number, parent?: DirNode, name = "") {
    this.#fs = fs;
    this.#node = node;
    this.#flags = flags;
    this.#parent = parent;
    this.#name = name;
    if (node.kind === "regular") node.opens += 1;
  }

  /** The last handle has gone: a file with no name left has gone too. */
  drop(): void {
    const n = this.#node;
    if (n.kind === "regular") n.opens -= 1;
    if (!this.#fs.watching) return;
    this.#fs.told(n, this.#flags & FsOpenFlags.write ? K.closeWrite : K.closeNowrite, this.#parent, this.#name);
    if (n.kind === "regular" && n.links === 0 && n.opens === 0) this.#fs.gone(n);
  }

  /** A change to what this is open on. */
  #changed(kinds: number): void { this.#fs.told(this.#node, kinds, this.#parent, this.#name); }

  #dir(): Result<DirNode, FsErrno> { return this.#node.kind === "directory" ? ok(this.#node) : err("notdir"); }

  read(len: number): Result<Uint8Array, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    const end = Math.min(n.size, this.#pos + len);
    const out = n.chunks === undefined ? n.data.slice(Math.min(this.#pos, n.size), end) : readChunks(n.chunks, this.#fs.chunk, this.#pos, end);
    this.#pos += out.length;
    if (n.atime <= n.mtime) n.atime = now();
    if (this.#fs.watching) this.#changed(K.access);
    return ok(out);
  }

  /** As `read`, from `offset`, leaving the position alone. */
  readAt(offset: bigint, len: number): Result<Uint8Array, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    const at = offset > BigInt(n.size) ? n.size : Number(offset);
    const out = n.chunks === undefined ? n.data.slice(at, Math.min(n.size, at + len)) : readChunks(n.chunks, this.#fs.chunk, at, Math.min(n.size, at + len));
    if (n.atime <= n.mtime) n.atime = now();
    if (this.#fs.watching) this.#changed(K.access);
    return ok(out);
  }

  write(data: Uint8Array): Result<number, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    if (this.#flags & FsOpenFlags.append) this.#pos = n.size;
    const r = this.#store(data, this.#pos);
    if (r.ok) this.#pos += r.value;
    return r;
  }

  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  writeAt(offset: bigint, data: Uint8Array): Result<number, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    if (offset > MAX_OFFSET) return err("inval");
    return this.#store(data, this.#flags & FsOpenFlags.append ? n.size : Number(offset));
  }

  #store(data: Uint8Array, pos: number): Result<number, FsErrno> {
    const n = this.#node as FileNode;
    if (n.chunks !== undefined) return this.#storeChunks(n, data, pos);
    // (Past what the array holds: too large for one array, or leaving a hole of a chunk, it goes into chunks.)
    if (pos + data.length > n.data.length && (pos + data.length > this.#fs.flatMax || pos - n.size >= this.#fs.chunk) && pos + data.length <= MAX_FILE) {
      return this.#fs.chunked(n) ? this.#storeChunks(n, data, pos) : err("nospc");
    }
    // Like a full disc: what fits is written, and the next write gets `nospc`.
    const counted = n.links > 0;
    const growth = Math.max(0, pos + data.length - n.size);
    const allowed = counted ? this.#fs.room(growth) : growth;
    // (Nothing is written if not even the hole before it fits.)
    if (pos + data.length > MAX_FILE || (growth > 0 && allowed === 0) || (growth > allowed && growth - allowed >= data.length)) return err("nospc");
    if (allowed < growth) data = data.subarray(0, data.length - (growth - allowed));
    const end = pos + data.length;
    if (end > n.data.length) {
      try {
        const grown = new Uint8Array(Math.max(end, Math.min(n.data.length * 2, this.#fs.limit, this.#fs.flatMax), 256));
        grown.set(n.data.subarray(0, n.size));
        n.data = grown;
      } catch {
        return err("nospc");
      }
    }
    n.data.set(data, pos);
    if (end > n.size) { if (counted) this.#fs.used += end - n.size; n.size = end; }
    n.ctime = n.mtime = now();
    if (this.#fs.watching) this.#changed(K.modify);
    return ok(data.length);
  }

  /** As `#store`, for a chunked file: a chunk is made where there is none, if the volume has room (counted by chunks) and memory; what fits is written. */
  #storeChunks(n: FileNode, data: Uint8Array, pos: number): Result<number, FsErrno> {
    const fs = this.#fs, chunk = fs.chunk, chunks = n.chunks!, counted = n.links > 0;
    if (pos + data.length > MAX_FILE) return err("nospc");
    let done = 0;
    while (done < data.length) {
      const at = pos + done, i = Math.floor(at / chunk), off = at - i * chunk;
      let c = chunks.get(i);
      if (!c) {
        if (counted && fs.room(chunk) < chunk) break;
        try { c = fs.allocate(chunk); } catch { break; }
        chunks.set(i, c);
        if (counted) fs.used += chunk;
      }
      const piece = Math.min(chunk - off, data.length - done);
      c.set(data.subarray(done, done + piece), off);
      done += piece;
    }
    if (done === 0 && data.length > 0) return err("nospc");
    if (pos + done > n.size) n.size = pos + done;
    n.ctime = n.mtime = now();
    if (fs.watching) this.#changed(K.modify);
    return ok(done);
  }

  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    const from = whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(n.size);
    const to = from + offset;
    if (to < 0n || to > MAX_OFFSET) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }

  stat(): Result<FsStat, FsErrno> { return ok(stat(this.#node, this.#fs)); }

  statFs(): Result<FsFsStat, FsErrno> {
    const fs = this.#fs;
    const blocks = fs.limit / BLOCK;
    const free = Math.max(0, blocks - Math.ceil(fs.used / BLOCK));
    // A RAM disc has no table of inodes to fill: files are counted as 0, as some Linux filing systems do.
    return ok({ fsType: "memfs", label: fs.label, dev: fs.dev, blockSize: BLOCK, blocks: BigInt(blocks), free: BigInt(free), available: BigInt(free), files: 0n, filesFree: 0n, nameMax: 255, readOnly: false });
  }

  setSize(size: bigint): Result<void, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    if (size > MAX_OFFSET) return err("nospc");
    const to = Number(size);
    const counted = n.links > 0;
    if (n.chunks === undefined && to > n.data.length && (to > this.#fs.flatMax || to - n.size >= this.#fs.chunk) && !this.#fs.chunked(n)) return err("nospc");
    if (n.chunks !== undefined) return this.#sizeChunks(n, to);
    if (counted && to > n.size && this.#fs.room(to - n.size) < to - n.size) return err("nospc");
    if (to > n.data.length) {
      try {
        const grown = new Uint8Array(to);
        grown.set(n.data.subarray(0, n.size));
        n.data = grown;
      } catch {
        return err("nospc");
      }
    } else if (to < n.size) {
      // (Shrunk well below what the array holds: a smaller array, so that memory the volume no longer counts is let go.)
      if (n.data.length - to > this.#fs.chunk && n.data.length > 2 * to) n.data = n.data.slice(0, to);
      else n.data.fill(0, to, n.size);
    }
    if (counted) this.#fs.used += to - n.size;
    n.size = to;
    n.ctime = n.mtime = now();
    if (this.#fs.watching) this.#changed(K.modify);
    return ok(undefined);
  }

  /** setSize of a chunked file: growing makes a hole (nothing held); shrinking lets go of the chunks past the end and zeros the rest of the last; to nothing, it is held in one array again. */
  #sizeChunks(n: FileNode, to: number): Result<void, FsErrno> {
    const fs = this.#fs, chunk = fs.chunk, counted = n.links > 0;
    if (to === 0) {
      if (counted) fs.used -= fs.held(n);
      n.chunks = undefined;
    } else if (to < n.size) {
      for (const [i, c] of n.chunks!) {
        if (i * chunk >= to) { n.chunks!.delete(i); if (counted) fs.used -= chunk; } else if ((i + 1) * chunk > to) c.fill(0, to - i * chunk);
      }
    }
    n.size = to;
    n.ctime = n.mtime = now();
    if (fs.watching) this.#changed(K.modify);
    return ok(undefined);
  }

  /** The first run of data at `offset` or after it (none: a hole to the end). A file in one array is all data. */
  dataAt(offset: bigint): Result<FsExtent | undefined, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (offset >= BigInt(n.size)) return err("nxio");
    if (n.chunks === undefined) return ok({ start: offset, end: BigInt(n.size) });
    const { chunk } = this.#fs, chunks = n.chunks, at = Number(offset), first = Math.floor(at / chunk);
    // (The next chunk held is most often near; past a wide hole, it is looked for among those there are.)
    let i = first;
    while (i < first + 64 && !chunks.has(i)) i += 1;
    if (!chunks.has(i)) {
      i = Infinity;
      for (const k of chunks.keys()) if (k > first && k < i) i = k;
      if (i === Infinity) return ok(undefined);
    }
    let end = i + 1;
    while (chunks.has(end)) end += 1;
    return ok({ start: BigInt(Math.max(at, i * chunk)), end: BigInt(Math.min(n.size, end * chunk)) });
  }

  /**
   * Zeros a range and lets go of every chunk that then holds nothing but zeros. A file in one array goes into chunks if
   * that lets go of a whole one, and is only written with zeros if not (or if there is no memory to do it).
   */
  punchHole(offset: bigint, len: bigint): Result<void, FsErrno> {
    const n = this.#node;
    if (n.kind !== "regular") return err(n.kind === "directory" ? "isdir" : "nxio");
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    const fs = this.#fs, { chunk } = fs, size = BigInt(n.size);
    if (offset < size && len > 0n) {
      const from = Number(offset), to = Number(offset + len > size ? size : offset + len);
      if (n.chunks === undefined) {
        n.data.fill(0, from, to);
        const freed = new Set<number>();
        for (let i = Math.floor(from / chunk); i * chunk < to; i++) if (blank(n.data.subarray(i * chunk, Math.min(n.size, (i + 1) * chunk)))) freed.add(i);
        if ([...freed].some((i) => (i + 1) * chunk <= n.size)) fs.chunked(n, (i) => freed.has(i));
      } else {
        // (By the chunks there are where they are fewer than those of the range.)
        const first = Math.floor(from / chunk), last = Math.ceil(to / chunk);
        const each = (i: number) => {
          const c = n.chunks!.get(i);
          if (!c) return;
          const whole = i * chunk >= from && Math.min(n.size, (i + 1) * chunk) <= to;
          if (!whole) c.fill(0, Math.max(0, from - i * chunk), Math.min(chunk, to - i * chunk));
          if (whole || blank(c)) { n.chunks!.delete(i); if (n.links > 0) fs.used -= chunk; }
        };
        if (last - first <= n.chunks.size) for (let i = first; i < last; i++) each(i);
        else for (const i of [...n.chunks.keys()]) if (i >= first && i < last) each(i);
      }
      n.ctime = n.mtime = now();
    }
    if (fs.watching) this.#changed(K.modify);
    return ok(undefined);
  }

  readDir(): Result<FsDirEntry[], FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    if (d.value.atime <= d.value.mtime) d.value.atime = now();
    if (this.#fs.watching) this.#changed(K.access);
    return ok([...d.value.entries].map(([name, n]) => ({ name, kind: n.kind, ino: n.ino })));
  }

  openAt(path: string, flags: number, mode: number): Result<MemDescriptor, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    let { node } = w.value;
    const { parent, name } = w.value;
    const existed = node !== undefined && node !== null;
    if (!node) {
      if (!(flags & FsOpenFlags.create)) return err("noent");
      if (flags & FsOpenFlags.directory) return err("inval");
      if (!changeable(parent)) return err("access");
      node = this.#fs.file(mode & 0o7777);
      parent.entries.set(name, node);
      parent.ctime = parent.mtime = now();
      if (this.#fs.watching) tell(parent, K.create, name);
    } else if (flags & FsOpenFlags.create && flags & FsOpenFlags.exclusive) {
      return err("exist");
    }
    if (node.kind === "symlink") {
      // FileSwitch follows it, or (O_NOFOLLOW) refuses.
      return err(flags & FsOpenFlags.nofollow ? "loop" : "link");
    } else if (node.kind !== "regular" && node.kind !== "directory") {
      // (A socket's name is not a file: it is connected to, not opened. A named pipe is opened by FileSwitch, which keeps the pipe.)
      return err("nxio");
    } else if (node.kind === "directory") {
      if (flags & (FsOpenFlags.write | FsOpenFlags.truncate)) return err("isdir");
      // Listing a directory needs its read bit.
      if (flags & FsOpenFlags.read && !(node.mode & 0o400)) return err("access");
    } else {
      if (flags & FsOpenFlags.directory) return err("notdir");
      // A file that already existed and has no write bit is protected; one with no read bit
      // cannot be read. (There is one user, the owner of every file: the owner's bits count.)
      if (existed && flags & (FsOpenFlags.write | FsOpenFlags.truncate) && !(node.mode & 0o222)) return err("access");
      if (existed && flags & FsOpenFlags.read && !(node.mode & 0o400)) return err("access");
      if (flags & FsOpenFlags.truncate) {
        if (!(flags & FsOpenFlags.write)) return err("inval");
        this.#fs.used -= this.#fs.held(node);
        node.data = new Uint8Array(0);
        node.chunks = undefined;
        node.size = 0;
        node.ctime = node.mtime = now();
        if (this.#fs.watching && existed) this.#fs.told(node, K.modify, parent, name);
      }
    }
    if (this.#fs.watching) this.#fs.told(node, K.open, parent, name);
    return ok(new MemDescriptor(this.#fs, node, flags, name === "" ? undefined : parent, name));
  }

  statAt(path: string): Result<FsStat, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    return w.value.node ? ok(stat(w.value.node, this.#fs)) : err("noent");
  }

  createDirAt(path: string, mode: number): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    if (w.value.node) return err("exist");
    if (!changeable(w.value.parent)) return err("access");
    w.value.parent.entries.set(w.value.name, this.#fs.dir(mode & 0o7777));
    w.value.parent.ctime = w.value.parent.mtime = now();
    if (this.#fs.watching) tell(w.value.parent, K.create, w.value.name, true);
    return ok(undefined);
  }

  #remove(path: string, wantDir: boolean): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    const { node, parent, name } = w.value;
    if (!node) return err("noent");
    if (name === "") return err("inval");
    if (!changeable(parent)) return err("access");
    if (wantDir) {
      if (node.kind !== "directory") return err("notdir");
      if (node.entries.size > 0) return err("notempty");
    } else if (node.kind === "directory") return err("isdir");
    parent.entries.delete(name);
    const t = now();
    parent.ctime = parent.mtime = t;
    if (this.#fs.watching) tell(parent, K.delete, name, node.kind === "directory");
    if (node.kind === "directory") { if (this.#fs.watching) this.#fs.gone(node); } else this.#fs.unname(node, t);
    return ok(undefined);
  }
  /** Changes what `path` names; a link there is followed (by FileSwitch: `link`) unless `follow` is false. */
  #set(path: string, change: (node: Node) => void, follow = true): Result<void, FsErrno> {
    // An empty path is this object itself: an open file's own times and mode (futimens, fchmod), even once it has no name.
    if (path === "") { change(this.#node); this.#node.ctime = now(); if (this.#fs.watching) this.#changed(K.attrib); return ok(undefined); }
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    if (!w.value.node) return err("noent");
    if (w.value.node.kind === "symlink" && follow) return err("link");
    change(w.value.node);
    // (The change time is now, even when the time set is in the past, as POSIX has it.)
    w.value.node.ctime = now();
    if (this.#fs.watching) this.#fs.told(w.value.node, K.attrib, w.value.parent, w.value.name);
    return ok(undefined);
  }
  setTimeAt(path: string, mtimeNs: bigint) { return this.#set(path, (n) => { n.mtime = mtimeNs; }); }
  setLinkTimeAt(path: string, mtimeNs: bigint) { return this.#set(path, (n) => { n.mtime = mtimeNs; }, false); }
  // (The set-user-ID, set-group-ID and sticky bits are kept and reported; with one user, who owns every file, none of them changes what may be done.)
  setModeAt(path: string, mode: number) { return this.#set(path, (n) => { n.mode = mode & 0o7777; }); }
  /** utimensat: either time, or both (none: left as it is). */
  setTimesAt(path: string, atimeNs: bigint | undefined, mtimeNs: bigint | undefined, follow: boolean) {
    return this.#set(path, (n) => { if (atimeNs !== undefined) n.atime = atimeNs; if (mtimeNs !== undefined) n.mtime = mtimeNs; }, follow);
  }
  /** The first symbolic link on `path`, and how far along it is. */
  readLinkAt(path: string): Result<FsLinkFound, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const seen: { link?: FsLinkFound } = {};
    const w = walk(d.value, path, (found) => { seen.link = found; });
    if (seen.link) return ok(seen.link);
    return w.ok ? err(w.value.node ? "inval" : "noent") : w;
  }
  symlinkAt(target: string, path: string): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    if (w.value.node || w.value.name === "") return err("exist");
    if (!changeable(w.value.parent)) return err("access");
    w.value.parent.entries.set(w.value.name, this.#fs.symlink(target));
    w.value.parent.ctime = w.value.parent.mtime = now();
    if (this.#fs.watching) tell(w.value.parent, K.create, w.value.name);
    return ok(undefined);
  }
  /** A second name for a node (a hard link): not for a directory. The name at `oldPath` is not followed if it is a link. */
  linkAt(oldPath: string, newPath: string): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const from = walk(d.value, oldPath);
    if (!from.ok) return from;
    const node = from.value.node;
    if (!node) return err("noent");
    if (node.kind === "directory") return err("perm");
    const to = walk(d.value, newPath);
    if (!to.ok) return to;
    if (to.value.node || to.value.name === "") return err("exist");
    if (!changeable(to.value.parent)) return err("access");
    to.value.parent.entries.set(to.value.name, node);
    node.links += 1;
    node.ctime = to.value.parent.ctime = to.value.parent.mtime = now();
    if (this.#fs.watching) { tell(node, K.attrib); tell(to.value.parent, K.create, to.value.name); }
    return ok(undefined);
  }
  renameAt(oldPath: string, newPath: string): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const from = walk(d.value, oldPath);
    if (!from.ok) return from;
    const to = walk(d.value, newPath);
    if (!to.ok) return to;
    const node = from.value.node;
    if (!node) return err("noent");
    if (from.value.name === "" || to.value.name === "") return err("inval");
    const target = to.value.node;
    if (target === node) return ok(undefined);
    // Both directories' names change; a directory moved to another parent changes its own "..".
    if (!changeable(from.value.parent) || !changeable(to.value.parent)) return err("access");
    if (node.kind === "directory" && from.value.parent !== to.value.parent && !(node.mode & 0o200)) return err("access");
    if (node.kind === "directory") {
      // A directory cannot be moved into itself.
      const inside = (dir: DirNode): boolean => dir === to.value.parent || [...dir.entries.values()].some((n) => n.kind === "directory" && inside(n));
      if (inside(node)) return err("inval");
      if (target && target.kind !== "directory") return err("notdir");
      if (target && target.entries.size > 0) return err("notempty");
    } else if (target?.kind === "directory") return err("isdir");
    // A name replaced by the move is gone (and the file with it, if that was its last).
    from.value.parent.entries.delete(from.value.name);
    to.value.parent.entries.set(to.value.name, node);
    node.ctime = from.value.parent.ctime = to.value.parent.ctime = from.value.parent.mtime = to.value.parent.mtime = now();
    if (this.#fs.watching) this.#fs.moved(node, from.value.parent, from.value.name, to.value.parent, to.value.name);
    if (target) { if (target.kind === "directory") { if (this.#fs.watching) this.#fs.gone(target); } else this.#fs.unname(target); }
    return ok(undefined);
  }
  /** Makes the name a Unix-domain socket is bound to (bind), or a named pipe (mkfifo). Nothing else that is neither file nor directory is kept. */
  makeNodeAt(path: string, kind: FsFileType, mode: number): Result<void, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    if (kind !== "socket" && kind !== "fifo") return err("perm");
    const w = walk(d.value, path);
    if (!w.ok) return w;
    if (w.value.node || w.value.name === "") return err("exist");
    if (!changeable(w.value.parent)) return err("access");
    w.value.parent.entries.set(w.value.name, this.#fs.socket(mode & 0o777, kind));
    w.value.parent.ctime = w.value.parent.mtime = now();
    if (this.#fs.watching) tell(w.value.parent, K.create, w.value.name);
    return ok(undefined);
  }
  /** Watches what `path` names (a link there itself). */
  watchAt(path: string, kinds: number): Result<MemWatch, FsErrno> {
    const d = this.#dir();
    if (!d.ok) return d;
    const w = walk(d.value, path);
    if (!w.ok) return w;
    return w.value.node ? ok(new MemWatch(this.#fs, w.value.node, kinds)) : err("noent");
  }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
  unlinkAt(path: string): Result<void, FsErrno> { return this.#remove(path, false); }
  removeDirAt(path: string): Result<void, FsErrno> { return this.#remove(path, true); }
}

export default {
  manifest: {
    title: "MemFS", version: "0.11.1", kind: "js", entry: "modules/memfs", isolation: "kernel",
    exports: ["ossys:fs/filesystem@0.11.0"], imports: ["ossys:fs/fileswitch@0.3"],
  },
  async init(ctx, args) {
    // One separate tree per name. With no argument there is a single one, called "memfs".
    const names = args.split(/\s+/).filter(Boolean);
    if (names.length === 0) names.push("memfs");
    const volumes = names.map((spec) => {
      const [name = "", size] = spec.split("=");
      return { name, fs: new MemFs(name, size === undefined ? DEFAULT_LIMIT : parseSize(spec, size)) };
    });
    const rootOf = (fs: MemFs) => new MemDescriptor(fs, fs.root, FsOpenFlags.read | FsOpenFlags.directory);
    // Like a RISC OS filing system, MemFS announces itself to FileSwitch, which mounts it.
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    for (const v of volumes) {
      const offered = await fileswitch.registerAsync(v.name, rootOf(v.fs) as never);
      if (!offered.ok) throw new Error(`FileSwitch refused to register ${v.name} (${offered.error})`);
    }
    /** The bytes held by a tree: what its files have been given, used or not. */
    const size = (fs: MemFs, dir: DirNode, seen = new Set<Node>()): number => [...dir.entries.values()].reduce((n, e) => {
      if (seen.has(e)) return n; // (a second name for a file holds no more)
      seen.add(e);
      return n + (e.kind === "directory" ? size(fs, e, seen) : e.kind === "regular" ? (e.chunks === undefined ? e.data.length : fs.held(e)) : 0);
    }, 0);
    return {
      async final() { for (const v of volumes) await fileswitch.unregisterAsync(v.name); },
      // Each volume is an area of memory, as the RAM disc was on RISC OS.
      areas: () => volumes.map((v) => ({ name: v.name, bytes: size(v.fs, v.fs.root) })),
      exports: {
        "ossys:fs/filesystem@0.11.0": { root: () => ok(rootOf(volumes[0]!.fs)) },
      },
    };
  },
} satisfies ModuleDefinition;
