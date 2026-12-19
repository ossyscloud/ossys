// ServedFS: file trees that programs serve, each mounted at /tmp/served/<name> (or, with -at, at a path the program
// names) for as long as its program keeps the connection open, read-only unless the program says it takes changes
// (-rw). A program listens on an abstract Unix-domain socket and runs the *command
//   servefs <socket> <name> [-rw] [-at <path>] [-open [<path>]]
// ServedFS connects to the socket (for a confined personality's program, within that personality's own names, as its
// own connects are), mounts the tree, says where, and with -open asks the Filer to show it (or a directory in it) in a
// viewer, as `filer open` does, without waiting for it (`servefs -open <path>` shows a directory of a tree mounted already: a confined program
// cannot reach the Filer itself). -at mounts it at a path of the program's (sshfs's mount point) where nothing is yet,
// or over an empty directory, not over the system's own directories; a confined program may not ask it. Then it asks the program what it wants to know of the tree, one question at a time,
// until the program closes the connection, when the mount goes. The RISC OS personality serves archives so: a viewer
// that RISC OS's SparkFS asks for on an archive opens on its mount, every program reads into it there, and what is
// saved or copied into it goes into the archive.
//
// Each message, either way, is a 32-bit length (little-endian, as every number here) and that many bytes.
//   "S" path                          answered  status, kind (1 file, 2 directory), size u64, mtime u64 (ms since 1970, 0 unknown)
//   "L" path                          answered  status, then for each entry: kind, size u64, mtime u64, name length u16, name
//   "R" offset u64, length u32, path  answered  status, the bytes (fewer at the end)
// and, with -rw, the changes, each answered with a status alone:
//   "W" mtime u64 (0 now), path length u32, path, data     the file, whole: made, or what it held replaced
//   "D" path                                               a file, or an empty directory, deleted
//   "M" path                                               a directory made
//   "N" path length u32, path, new path                    renamed or moved within the tree (what is at the new path replaced)
//   "T" mtime u64, path                                    its time set
// Paths are within the tree, "/" between names, "" its root. A status is 0, else one of STATUS's errnos.
//
// What is listed is kept for a few seconds, so that a viewer's stat of each entry asks nothing more; a file open for
// reading holds the piece it read last. A file open for writing is kept here, whole, and given to the program in one
// "W" when it is closed (a program that serves an archive writes a file into it whole in any case); until then it is
// listed with what it holds. Nothing here is on any other filing system's path: in its own worker, and idle until a
// program asks.
import { err, FsOpenFlags, ok, SYSTEM_TOPS, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFsStat, type FsStat, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";

/** Where the trees are mounted, and the Filer's socket (programs/system/filer.c). */
const ROOT = "/tmp/served";
const FILER = "@ossys-filer";
/** ServedFS's device numbers: major 8, a tree's number the minor (the image is 2, DevFS 3, OPFS 4, ProcFS 5, HostFS 6, CloudFS 7). */
const DEV_MAJOR = 8n << 32n;
/** How long a listing answers for the entries in it. */
const LISTED_MS = 5000;
/** How much a read asks of the program at once. */
const PIECE = 1 << 20;
/** The errnos a program's status stands for, by number from 1. */
const STATUS: FsErrno[] = ["noent", "notdir", "isdir", "io", "access", "inval", "exist", "notempty", "rofs"];
const WRITING = FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate | FsOpenFlags.append;

const utf8 = new TextEncoder();
const text = new TextDecoder();

type Kind = "regular" | "directory";
interface Node { kind: Kind; size: bigint; mtimeMs: bigint }

/** A path within a tree with "." and ".." taken off; null if it climbs above the tree's root. */
function within(base: string, path: string): string | null {
  const parts = base ? base.split("/") : [];
  for (const p of path.split("/")) {
    if (p === "..") { if (parts.pop() === undefined) return null; } else if (p !== "" && p !== ".") parts.push(p);
  }
  return parts.join("/");
}

/** An inode for a path: FNV-1a, 64 bits, with 1 for the root. */
function inoOf(path: string): bigint {
  if (!path) return 1n;
  let h = 0xcbf29ce484222325n;
  for (const b of utf8.encode(path)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h | 2n;
}

/** The directory a path is in, and its last name. */
function split(path: string): [string, string] {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? ["", path] : [path.slice(0, slash), path.slice(slash + 1)];
}

/** Why a tree may not be mounted at `path` as written ("" if it may): an absolute path of plain names, not /, /home
 * itself or the system's top-level directories (but within /tmp). */
export function atProblem(path: string): string {
  if (!path.startsWith("/")) return "the path must be absolute";
  const parts = path.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === ".." || [...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))) return "a path of plain names, please";
  if (path !== `/${parts.join("/")}`) return `write it as /${parts.join("/")}`;
  if (parts.length === 0 || (parts.length === 1 && (parts[0] === "home" || parts[0] === "tmp"))) return `${path} is the system's`;
  if (parts[0] !== "tmp" && SYSTEM_TOPS.includes(parts[0]!)) return `/${parts[0]} is the system's`;
  if (parts[0] === "home" && parts[1] === ".unsaved") return "/home/.unsaved is the system's";
  if (parts[0] === "tmp" && parts[1] === "served") return "/tmp/served is ServedFS's own";
  return "";
}

/** One program's tree: its connection, the questions waiting for answers, what it has listed, and the files open for
 * writing in it. */
class Tree {
  readonly dev: bigint;
  name: string;
  readonly writable: boolean;
  readonly #end: FsDescriptor;
  readonly #log: (line: string) => void;
  #waiting: { resolve(r: Uint8Array | null): void }[] = [];
  #sending: Promise<unknown> = Promise.resolve();
  #gone = false;
  readonly #listed = new Map<string, { at: number; entries: Map<string, Node> }>();
  /** Files open for writing (or written and not yet answered for), by path: what stat and listings give for them. */
  readonly writing = new Map<string, { node: Node; count: number }>();

  constructor(end: FsDescriptor, number: number, name: string, writable: boolean, log: (line: string) => void) {
    this.#end = end;
    this.dev = DEV_MAJOR | BigInt(number);
    this.name = name;
    this.writable = writable;
    this.#log = log;
  }

  get gone(): boolean { return this.#gone; }

  /** The program's answers, in the order the questions went; ends when the connection does. */
  async answers(): Promise<void> {
    // (What has come and not been taken: buf[from, to), grown by doubling, so that a long answer is copied once.)
    let buf = new Uint8Array(65536), from = 0, to = 0;
    for (;;) {
      while (to - from >= 4) {
        const len = new DataView(buf.buffer, from).getUint32(0, true);
        if (to - from < 4 + len) break;
        this.#waiting.shift()?.resolve(buf.slice(from + 4, from + 4 + len));
        from += 4 + len;
      }
      const r = await this.#end.readAsync(65536).catch(() => null);
      if (!r || !r.ok || r.value.length === 0) break;
      if (to + r.value.length > buf.length) {
        const kept = buf.subarray(from, to);
        const grown = to - from + r.value.length > buf.length / 2 ? new Uint8Array(Math.max(buf.length * 2, (to - from + r.value.length) * 2)) : buf;
        grown.set(kept);
        buf = grown; to -= from; from = 0;
      }
      buf.set(r.value, to);
      to += r.value.length;
    }
    this.#gone = true;
    for (const w of this.#waiting.splice(0)) w.resolve(null);
    await this.#end.dropAsync().catch(() => {});
  }

  /** Asks the program one question: its answer's status, and what follows it. */
  async ask(body: Uint8Array): Promise<Result<DataView, FsErrno>> {
    if (this.#gone) return err("io");
    const answer = new Promise<Uint8Array | null>((resolve) => this.#waiting.push({ resolve }));
    // (Questions go one after another, each whole.)
    this.#sending = this.#sending.then(() => send(this.#end, body)).catch(() => {});
    const got = await answer;
    if (!got || got.length === 0) return err("io");
    if (got[0] !== 0) return err(STATUS[got[0]! - 1] ?? "io");
    return ok(new DataView(got.buffer, got.byteOffset + 1, got.length - 1));
  }

  async list(path: string): Promise<Result<Map<string, Node>, FsErrno>> {
    const r = await this.#list(path);
    if (!r.ok || this.writing.size === 0) return r;
    let entries = r.value;
    for (const [p, w] of this.writing) {
      const [dir, leaf] = split(p);
      if (dir === path) { if (entries === r.value) entries = new Map(entries); entries.set(leaf, w.node); }
    }
    return ok(entries);
  }

  async #list(path: string): Promise<Result<Map<string, Node>, FsErrno>> {
    const kept = this.#listed.get(path);
    if (kept && performance.now() - kept.at < LISTED_MS) return ok(kept.entries);
    const r = await this.ask(question("L", path));
    if (!r.ok) return r;
    const v = r.value, entries = new Map<string, Node>();
    for (let at = 0; at + 19 <= v.byteLength;) {
      const kind: Kind = v.getUint8(at) === 2 ? "directory" : "regular";
      const size = v.getBigUint64(at + 1, true), mtimeMs = v.getBigUint64(at + 9, true), n = v.getUint16(at + 17, true);
      const name = text.decode(new Uint8Array(v.buffer, v.byteOffset + at + 19, n));
      at += 19 + n;
      if (name && name !== "." && name !== ".." && !name.includes("/")) entries.set(name, { kind, size, mtimeMs });
    }
    this.#listed.set(path, { at: performance.now(), entries });
    return ok(entries);
  }

  async stat(path: string): Promise<Result<Node, FsErrno>> {
    const w = this.writing.get(path);
    if (w) return ok(w.node);
    if (path) {
      const slash = path.lastIndexOf("/");
      const kept = this.#listed.get(slash < 0 ? "" : path.slice(0, slash));
      const node = kept && performance.now() - kept.at < LISTED_MS ? kept.entries.get(path.slice(slash + 1)) : undefined;
      if (node) return ok(node);
    }
    const r = await this.ask(question("S", path));
    if (!r.ok) return r;
    const v = r.value;
    if (v.byteLength < 17) return err("io");
    return ok({ kind: v.getUint8(0) === 2 ? "directory" : "regular", size: v.getBigUint64(1, true), mtimeMs: v.getBigUint64(9, true) });
  }

  async read(path: string, offset: number, length: number): Promise<Result<Uint8Array, FsErrno>> {
    const head = new Uint8Array(12);
    const d = new DataView(head.buffer);
    d.setBigUint64(0, BigInt(offset), true);
    d.setUint32(8, length, true);
    const r = await this.ask(question("R", path, head));
    if (!r.ok) return r;
    return ok(new Uint8Array(r.value.buffer, r.value.byteOffset, r.value.byteLength).slice());
  }

  /** Asks for a change, and forgets what was listed of the directories it touches. */
  async change(op: string, path: string, fields = new Uint8Array(0)): Promise<Result<void, FsErrno>> {
    this.forget(path);
    const r = await this.ask(question(op, path, fields));
    this.forget(path);
    return r.ok ? ok(undefined) : r;
  }

  forget(path: string): void {
    this.#listed.delete(split(path)[0]);
    this.#listed.delete(path);
  }

  /** A file written whole: "W". Until the program has answered, stat and listings give what it holds. */
  async save(path: string, data: Uint8Array, mtimeMs: bigint): Promise<Result<void, FsErrno>> {
    const head = new Uint8Array(12), p = utf8.encode(path);
    const d = new DataView(head.buffer);
    d.setBigUint64(0, mtimeMs, true);
    d.setUint32(8, p.length, true);
    const out = new Uint8Array(1 + 12 + p.length + data.length);
    out[0] = 87;                                                        // "W"
    out.set(head, 1); out.set(p, 13); out.set(data, 13 + p.length);
    this.forget(path);
    const r = await this.ask(out);
    this.forget(path);
    if (!r.ok) this.#log(`${this.name}/${path}: not written (${r.error})`);
    return r.ok ? ok(undefined) : r;
  }

  statOf(path: string, n: Node): FsStat {
    const w = this.writable ? 0o200 : 0;
    return { kind: n.kind, size: n.kind === "regular" ? n.size : 0n, mtimeNs: n.mtimeMs * 1_000_000n, mode: (n.kind === "directory" ? 0o555 : 0o444) | w, ino: inoOf(path), dev: this.dev, nlink: 1 };
  }

  statFs(): Result<FsFsStat, FsErrno> {
    return ok({ fsType: "served", label: this.name, dev: this.dev, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: !this.writable });
  }
}

/** A question: its letter, any fixed fields, then the path. */
function question(op: string, path: string, fields = new Uint8Array(0)): Uint8Array {
  const p = utf8.encode(path);
  const out = new Uint8Array(1 + fields.length + p.length);
  out[0] = op.charCodeAt(0);
  out.set(fields, 1);
  out.set(p, 1 + fields.length);
  return out;
}

/** How much of a message goes in one write: a file written whole may be far larger than a call carries. */
const WRITE_PIECE = 1 << 16;

/** Writes one message: its length, then it. */
async function send(end: FsDescriptor, body: Uint8Array): Promise<void> {
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, true);
  out.set(body, 4);
  for (let done = 0; done < out.length;) {
    const r = await end.writeAsync(out.subarray(done, done + WRITE_PIECE));
    if (!r.ok || r.value === 0) throw new Error("the program has gone");
    done += r.value;
  }
}

/** Answers what a descriptor must for something it is not. */
const refused = {
  write: () => err<FsErrno>("rofs"), setSize: () => err<FsErrno>("rofs"), createDirAt: () => err<FsErrno>("rofs"), unlinkAt: () => err<FsErrno>("rofs"),
  removeDirAt: () => err<FsErrno>("rofs"), renameAt: () => err<FsErrno>("rofs"), setTimeAt: () => err<FsErrno>("rofs"), setModeAt: () => err<FsErrno>("rofs"),
  waitReadable: () => ok(true), getTerminal: () => err<FsErrno>("notty"), setTerminal: () => err<FsErrno>("notty"),
};

/** A file in a tree, open for reading: the piece it read last is kept. */
class ServedFile implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #path: string;
  readonly #node: Node;
  #pos = 0;
  #piece: { at: number; bytes: Uint8Array } | null = null;
  constructor(tree: Tree, path: string, node: Node) { this.#tree = tree; this.#path = path; this.#node = node; }

  async read(len: number): Promise<Result<Uint8Array, FsErrno>> {
    const size = Number(this.#node.size);
    if (this.#pos >= size || len === 0) return ok(new Uint8Array(0));
    const p = this.#piece;
    if (!p || this.#pos < p.at || this.#pos >= p.at + p.bytes.length) {
      const got = await this.#tree.read(this.#path, this.#pos, Math.min(Math.max(len, PIECE), size - this.#pos));
      if (!got.ok) return got;
      if (got.value.length === 0) return ok(got.value);
      this.#piece = { at: this.#pos, bytes: got.value };
    }
    const q = this.#piece!;
    const out = q.bytes.subarray(this.#pos - q.at, this.#pos - q.at + len).slice();
    this.#pos += out.length;
    return ok(out);
  }
  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : this.#node.size) + offset;
    if (to < 0n) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }
  stat() { return ok(this.#tree.statOf(this.#path, this.#node)); }
  statFs() { return this.#tree.statFs(); }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  write = refused.write; setSize = refused.setSize; createDirAt = refused.createDirAt; unlinkAt = refused.unlinkAt; removeDirAt = refused.removeDirAt;
  renameAt = refused.renameAt; setTimeAt = refused.setTimeAt; setModeAt = refused.setModeAt; waitReadable = refused.waitReadable;
  getTerminal = refused.getTerminal; setTerminal = refused.setTerminal;
}

/** A file in a tree open for writing: what it holds is kept here, and given to the program whole when it is closed
 * (or synced). */
class ServedWriter implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #path: string;
  readonly #append: boolean;
  readonly #entry: { node: Node; count: number };
  #data: Uint8Array;
  #size: number;
  #pos = 0;
  #changed: boolean;
  #mtimeMs = 0n;
  constructor(tree: Tree, path: string, data: Uint8Array, append: boolean, made: boolean) {
    this.#tree = tree; this.#path = path; this.#append = append;
    this.#data = data; this.#size = data.length; this.#changed = made;
    const was = tree.writing.get(path);
    this.#entry = was ?? { node: { kind: "regular", size: BigInt(data.length), mtimeMs: BigInt(Date.now()) }, count: 0 };
    this.#entry.count++;
    tree.writing.set(path, this.#entry);
    tree.forget(path);
  }

  #room(n: number): void {
    if (n <= this.#data.length) return;
    const grown = new Uint8Array(Math.max(n, this.#data.length * 2, 4096));
    grown.set(this.#data.subarray(0, this.#size));
    this.#data = grown;
  }
  #resized(n: number): void {
    if (n > this.#size) { this.#room(n); this.#data.fill(0, this.#size, n); }
    this.#size = n;
    this.#entry.node = { kind: "regular", size: BigInt(n), mtimeMs: BigInt(Date.now()) };
    this.#changed = true;
  }

  write(data: Uint8Array): Result<number, FsErrno> {
    if (this.#append) this.#pos = this.#size;
    this.#put(data, this.#pos);
    this.#pos += data.length;
    return ok(data.length);
  }
  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  writeAt(offset: bigint, data: Uint8Array): Result<number, FsErrno> {
    this.#put(data, this.#append ? this.#size : Number(offset));
    return ok(data.length);
  }
  #put(data: Uint8Array, pos: number): void {
    const end = pos + data.length;
    if (end > this.#size) this.#resized(end); else { this.#changed = true; this.#entry.node = { ...this.#entry.node, mtimeMs: BigInt(Date.now()) }; }
    this.#data.set(data, pos);
  }
  read(len: number): Result<Uint8Array, FsErrno> {
    const out = this.#data.slice(Math.min(this.#pos, this.#size), Math.min(this.#pos + len, this.#size));
    this.#pos += out.length;
    return ok(out);
  }
  /** As `read`, from `offset`, leaving the position alone. */
  readAt(offset: bigint, len: number): Result<Uint8Array, FsErrno> {
    const at = offset > BigInt(this.#size) ? this.#size : Number(offset);
    return ok(this.#data.slice(at, Math.min(at + len, this.#size)));
  }
  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#size)) + offset;
    if (to < 0n) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }
  setSize(size: bigint): Result<void, FsErrno> { this.#resized(Number(size)); return ok(undefined); }
  setTimeAt(path: string, mtimeNs: bigint): Result<void, FsErrno> {
    if (path !== "") return err("notdir");
    this.#mtimeMs = mtimeNs / 1_000_000n;
    this.#entry.node = { ...this.#entry.node, mtimeMs: this.#mtimeMs };
    this.#changed = true;
    return ok(undefined);
  }
  setModeAt(path: string): Result<void, FsErrno> { return path === "" ? ok(undefined) : err("notdir"); }
  stat() { return ok(this.#tree.statOf(this.#path, this.#entry.node)); }
  statFs() { return this.#tree.statFs(); }
  /** What it holds, to the program now (fsync). */
  async sync(): Promise<Result<void, FsErrno>> {
    if (!this.#changed) return ok(undefined);
    this.#changed = false;
    return this.#tree.save(this.#path, this.#data.subarray(0, this.#size), this.#mtimeMs);
  }
  async drop(): Promise<void> {
    // (The save is asked at once, so that whatever is asked of the tree after the close is answered after it.)
    const saved = this.sync();
    if (--this.#entry.count === 0) await saved.finally(() => { if (this.#entry.count === 0 && this.#tree.writing.get(this.#path) === this.#entry) this.#tree.writing.delete(this.#path); });
    else await saved;
  }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  waitReadable = refused.waitReadable; getTerminal = refused.getTerminal; setTerminal = refused.setTerminal;
}

/** A directory in a tree. */
class ServedDir implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #path: string;
  constructor(tree: Tree, path: string) { this.#tree = tree; this.#path = path; }

  async openAt(path: string, flags: number): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const at = within(this.#path, path);
    if (at === null) return err("noent");
    const node = await this.#tree.stat(at);
    if (!node.ok && (node.error !== "noent" || !(flags & FsOpenFlags.create))) return node;
    if (flags & WRITING) {
      if (node.ok && node.value.kind === "directory") return err("isdir");
      if (!this.#tree.writable) return err("rofs");
      if (node.ok && flags & FsOpenFlags.create && flags & FsOpenFlags.exclusive) return err("exist");
      if (!node.ok) {
        // A new file: in a directory that is there.
        const dir = await this.#tree.stat(split(at)[0]);
        if (!dir.ok) return dir;
        if (dir.value.kind !== "directory") return err("notdir");
      }
      // What it holds already, unless it is new or emptied: read whole, as it will be written.
      let data: Uint8Array = new Uint8Array(0);
      if (node.ok && !(flags & FsOpenFlags.truncate) && node.value.size > 0n) {
        const was = await new ServedFile(this.#tree, at, node.value).read(Number(node.value.size));
        if (!was.ok) return was;
        data = was.value;
      }
      return ok(new ServedWriter(this.#tree, at, data, !!(flags & FsOpenFlags.append), !node.ok || !!(flags & FsOpenFlags.truncate)));
    }
    if (!node.ok) return node;
    if (node.value.kind === "directory") return ok(new ServedDir(this.#tree, at));
    if (flags & FsOpenFlags.directory) return err("notdir");
    return ok(new ServedFile(this.#tree, at, node.value));
  }
  async statAt(path: string): Promise<Result<FsStat, FsErrno>> {
    const at = within(this.#path, path);
    if (at === null) return err("noent");
    const node = await this.#tree.stat(at);
    return node.ok ? ok(this.#tree.statOf(at, node.value)) : node;
  }
  async stat(): Promise<Result<FsStat, FsErrno>> { return this.statAt("."); }
  statFs() { return this.#tree.statFs(); }
  async readDir(): Promise<Result<FsDirEntry[], FsErrno>> {
    const r = await this.#tree.list(this.#path);
    if (!r.ok) return r;
    return ok([...r.value].map(([name, n]) => ({ name, kind: n.kind, ino: inoOf(this.#path ? `${this.#path}/${name}` : name) })));
  }
  read() { return err("isdir" as const); }
  seek() { return err("isdir" as const); }
  write() { return err("isdir" as const); }
  setSize() { return err("isdir" as const); }

  /** A path for a change: within the tree, not its root, and the tree takes changes. */
  #changing(path: string): Result<string, FsErrno> {
    const at = within(this.#path, path);
    if (at === null || at === "") return err(at === null ? "noent" : "busy");
    return this.#tree.writable ? ok(at) : err("rofs");
  }
  async createDirAt(path: string): Promise<Result<void, FsErrno>> {
    const at = this.#changing(path);
    if (!at.ok) return at;
    if ((await this.#tree.stat(at.value)).ok) return err("exist");
    return this.#tree.change("M", at.value);
  }
  async unlinkAt(path: string): Promise<Result<void, FsErrno>> {
    const at = this.#changing(path);
    if (!at.ok) return at;
    const node = await this.#tree.stat(at.value);
    if (!node.ok) return node;
    if (node.value.kind === "directory") return err("isdir");
    return this.#tree.change("D", at.value);
  }
  async removeDirAt(path: string): Promise<Result<void, FsErrno>> {
    const at = this.#changing(path);
    if (!at.ok) return at;
    const inside = await this.#tree.list(at.value);
    if (!inside.ok) return inside;
    if (inside.value.size) return err("notempty");
    return this.#tree.change("D", at.value);
  }
  async renameAt(oldPath: string, newPath: string): Promise<Result<void, FsErrno>> {
    const from = this.#changing(oldPath), to = this.#changing(newPath);
    if (!from.ok) return from;
    if (!to.ok) return to;
    if (from.value === to.value) return ok(undefined);
    if (to.value.startsWith(`${from.value}/`)) return err("inval");
    // ("N", the old path's length and the old path as fields, then the new path.)
    const p = utf8.encode(from.value), fields = new Uint8Array(4 + p.length);
    new DataView(fields.buffer).setUint32(0, p.length, true);
    fields.set(p, 4);
    this.#tree.forget(from.value);
    const r = await this.#tree.change("N", to.value, fields);
    this.#tree.forget(from.value);
    return r;
  }
  async setTimeAt(path: string, mtimeNs: bigint): Promise<Result<void, FsErrno>> {
    const at = this.#changing(path);
    if (!at.ok) return path === "" && this.#tree.writable ? ok(undefined) : at;
    const w = this.#tree.writing.get(at.value);
    if (w) { w.node = { ...w.node, mtimeMs: mtimeNs / 1_000_000n }; return ok(undefined); }
    const t = new Uint8Array(8);
    new DataView(t.buffer).setBigUint64(0, mtimeNs / 1_000_000n, true);
    return this.#tree.change("T", at.value, t);
  }
  /** Permissions: an archive keeps its own attributes, which are not these; taken and left. */
  setModeAt() { return this.#tree.writable ? ok(undefined) : err<FsErrno>("rofs"); }
  waitReadable = refused.waitReadable; getTerminal = refused.getTerminal; setTerminal = refused.setTerminal;
}

/** A command's words: separated by spaces, a word in double quotes may hold them. */
export function words(tail: string): string[] {
  const out: string[] = [];
  for (const m of tail.matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2]!);
  return out;
}

/** A tree's name as a single name in /tmp/served: no "/" or control characters, not "." or "..", not too long. */
export function mountName(asked: string): string {
  const name = [...asked].map((c) => (c === "/" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? "_" : c)).join("").trim().slice(0, 200);
  return name && name !== "." && name !== ".." ? name : "served";
}

export default {
  manifest: {
    // In a worker of its own: on no other filing system's path, and waiting on programs that may be slow to answer.
    title: "ServedFS", version: "0.3.2", kind: "js", entry: "modules/servedfs", isolation: "worker",
    exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:net/local@0.2"],
    commands: [
      { name: "servefs", syntax: "*servefs <@socket> <name> [-rw] [-at <path>] [-open [<path>]]  or  *servefs -open <directory in a served tree>", help: "Mounts at /tmp/served/<name> the tree the program listening on the abstract socket serves, for as long as it keeps the connection: read-only, or with -rw taking changes, which the program makes; with -at, at that path instead, where nothing is or over an empty directory; with -open, shows it (or a directory in it) in a viewer. -open alone shows a directory of a tree mounted already." },
    ],
  },
  async init(ctx) {
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const local = await ctx.lookup("ossys:net/local@0.2");
    /** The trees mounted now, by where (their names in /tmp/served, or the paths -at named), and how many there have been. */
    const trees = new Map<string, Tree>();
    let count = 0;

    /** Asks the Filer to show a directory, as `filer open` does: a line on its socket, and its answer. Null, or why not. */
    const filerOpen = async (path: string): Promise<string | null> => {
      const c = await local.connectAsync(FILER, new Uint8Array(0), 1, false);
      if (!c.ok) return `the Filer is not there (${c.error})`;
      const end = c.value.end;
      try {
        const w = await end.writeAsync(utf8.encode(`-\topen\t${path}\n`));
        if (!w.ok) return `the Filer did not listen (${w.error})`;
        let reply = "";
        for (let r; !reply.includes("\n") && (r = await end.readAsync(256)).ok && r.value.length;) reply += text.decode(r.value);
        return reply.startsWith("ok") ? null : reply.replace(/^error /, "").trim() || "the Filer did not answer";
      } finally { await end.dropAsync().catch(() => {}); }
    };

    /** Asks for a viewer without waiting for it: the Filer reads the tree to show it, which its program can answer only
     * once the command that asked has returned to it. */
    const show = (path: string) => void filerOpen(path).then((why) => { if (why) ctx.log(`cannot show ${path}: ${why}`); });

    /** Why nothing may be mounted at `path` now ("" if it may): something mounted there, a file, or a directory holding anything. */
    const occupied = async (path: string): Promise<string> => {
      const mounts = await fileswitch.mountsAsync().catch(() => []);
      if (mounts.some((m) => m.path === path)) return `something is already mounted at ${path}`;
      const root = await fileswitch.rootAsync();
      if (!root.ok) return "";
      try {
        const rel = path.slice(1);
        const st = await root.value.statAtAsync(rel);
        if (!st.ok) return st.error === "noent" ? "" : `${path} cannot be looked at (${st.error})`;
        if (st.value.kind !== "directory") return `${path} is not a directory`;
        const dir = await root.value.openAtAsync(rel, FsOpenFlags.read | FsOpenFlags.directory, 0);
        if (!dir.ok) return `${path} cannot be read (${dir.error})`;
        const list = await dir.value.readDirAsync();
        await dir.value.dropAsync().catch(() => {});
        return list.ok && list.value.length > 0 ? `${path} is not empty` : "";
      } finally { await root.value.dropAsync().catch(() => {}); }
    };

    /** A program's tree, from its connection to its end; the mount's path, or why not. `at`: where the program asked. */
    const serve = async (socket: string, asked: string, writable: boolean, confined: string | undefined, at: string | null): Promise<{ path: string } | { why: string }> => {
      if (at !== null) {
        const why = atProblem(at) || await occupied(at);
        if (why) return { why: `cannot mount at ${at}: ${why}` };
      }
      // (A confined program's names are within its personality's own: what it bound "@x" is that.)
      const key = confined ? `${confined}\0${socket}` : socket;
      const c = await local.connectAsync(key, new Uint8Array(0), 1, false);
      if (!c.ok) return { why: `cannot connect to ${socket} (${c.error})` };
      const end = c.value.end;
      const base = mountName(asked);
      let name = base, n = 2;
      const where = () => at ?? `${ROOT}/${name}`;
      const next = () => { do name = `${base} (${n++})`; while (trees.has(where())); };
      if (at === null && trees.has(where())) next();
      const number = ++count, registered = `served-${number}`;
      const tree = new Tree(end, number, name, writable, (line) => ctx.log(line));
      const offered = await fileswitch.registerAsync(registered, new ServedDir(tree, "") as never);
      let mounted = offered.ok ? await fileswitch.mountAsync(where(), registered, !writable) : offered;
      // (A name another tree holds: the next one.)
      while (at === null && offered.ok && !mounted.ok && mounted.error === "busy" && n < 20) { next(); mounted = await fileswitch.mountAsync(where(), registered, !writable); }
      tree.name = name;
      const path = where();
      if (!mounted.ok) {
        if (offered.ok) await fileswitch.unregisterAsync(registered).catch(() => {});
        await end.dropAsync().catch(() => {});
        return { why: `cannot mount ${path} (${mounted.error})` };
      }
      trees.set(path, tree);
      ctx.log(`${path}: served by process ${c.value.peerPid}`);
      // (Its mount goes with it, so that the name is free for the next.)
      void tree.answers().then(async () => {
        trees.delete(path);
        await fileswitch.unmountAsync(path).catch(() => {});
        await fileswitch.unregisterAsync(registered).catch(() => {});
      });
      return { path };
    };

    const syntax = "Syntax: *servefs <@socket> <name> [-rw] [-at <path>] [-open [<path>]]  or  *servefs -open <directory in a served tree>\n";
    return {
      async command(_name, tail, out, confined) {
        const w = words(tail);
        // A directory of a tree mounted already, shown again.
        if (w.length === 2 && w[0] === "-open") {
          const at = within("", w[1]!.replace(/^\/+/, ""));
          const full = `/${at ?? ""}`;
          if (at === null || ![...trees.keys()].some((m) => full === m || full.startsWith(`${m}/`))) { await out.write(`servefs: ${w[1]} is not in a tree served here\n`); return 1; }
          show(full);
          return 0;
        }
        const open = w.indexOf("-open");
        const inside = open >= 0 ? w.splice(open, 2)[1] ?? "" : null;
        const rw = w.indexOf("-rw");
        if (rw >= 0) w.splice(rw, 1);
        const atAt = w.indexOf("-at");
        const at = atAt >= 0 ? w.splice(atAt, 2)[1] ?? "" : null;
        if (w.length !== 2 || !w[0]!.startsWith("@") || w[0]!.length < 2 || at === "") { await out.write(syntax); return 1; }
        // (A confined program serves only into /tmp/served: its personality names no paths outside its reach.)
        if (at !== null && confined) { await out.write("servefs: -at is not for a confined program\n"); return 1; }
        const r = await serve(w[0]!, w[1]!, rw >= 0, confined, at);
        if ("why" in r) { await out.write(`servefs: ${r.why}\n`); return 1; }
        await out.write(`${r.path}\n`);
        if (inside === null) return 0;
        const rel = within("", inside);
        if (rel === null) { await out.write(`servefs: ${inside} is not in the tree\n`); return 1; }
        show(rel ? `${r.path}/${rel}` : r.path);
        return 0;
      },
      async final() {
        for (const path of [...trees.keys()]) { trees.delete(path); await fileswitch.unmountAsync(path).catch(() => {}); }
        for (let n = 1; n <= count; n++) await fileswitch.unregisterAsync(`served-${n}`).catch(() => {});
      },
    };
  },
} satisfies ModuleDefinition;
