// node:fs and node:fs/promises over FileSwitch's descriptors (the same calls the POSIX personality makes). The calls
// are synchronous underneath, as a file on OSSys's filing systems answers at once; the callback forms call back at the
// event loop's next turn and the promise forms resolve at once. Errors are Node's (code, errno, syscall, path).
import { FsChangeKinds, FsOpenFlags, FsReadiness, userBits, type FsDescriptor, type FsErrno, type FsFileswitch, type FsStat, type Result } from "../../../abi/src/process.ts";
import { argType, nodeError, sysError } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { sys } from "../sys.ts";
import { Buffer, encodeText } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { Readable, Writable } from "./stream.ts";
import { writeAllSync } from "./tty.ts";

const CHUNK = 512 * 1024;
type Cb<T = unknown> = (err: Error | null, value?: T) => void;
type PathLike = string | Uint8Array | URL;

const S_IF: Record<string, number> = { unknown: 0, fifo: 0o010000, "character-device": 0o020000, directory: 0o040000, regular: 0o100000, symlink: 0o120000, socket: 0o140000, "block-device": 0o060000 };

export const constants = {
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1,
  UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3, UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7,
  EXTENSIONLESS_FORMAT_JAVASCRIPT: 0, EXTENSIONLESS_FORMAT_WASM: 1,
  S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o040000, S_IFCHR: 0o020000, S_IFBLK: 0o060000, S_IFIFO: 0o010000, S_IFLNK: 0o120000, S_IFSOCK: 0o140000,
  O_CREAT: 0o100, O_EXCL: 0o200, UV_FS_O_FILEMAP: 0, O_NOCTTY: 0o400, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_DIRECTORY: 0o200000,
  O_NOATIME: 0o1000000, O_NOFOLLOW: 0o400000, O_SYNC: 0o4010000, O_DSYNC: 0o10000, O_DIRECT: 0o40000, O_NONBLOCK: 0o4000,
  S_IRWXU: 0o700, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100, S_IRWXG: 0o70, S_IRGRP: 0o40, S_IWGRP: 0o20, S_IXGRP: 0o10,
  S_IRWXO: 0o7, S_IROTH: 0o4, S_IWOTH: 0o2, S_IXOTH: 0o1, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4, COPYFILE_FICLONE_FORCE: 4,
};
const { F_OK, R_OK, W_OK, X_OK } = constants;

// ---- what is returned ----

class StatsBase {
  dev!: number | bigint; ino!: number | bigint; mode!: number | bigint; nlink!: number | bigint; uid!: number | bigint; gid!: number | bigint;
  rdev!: number | bigint; size!: number | bigint; blksize!: number | bigint; blocks!: number | bigint;
  #is(t: number) { return (Number(this.mode) & 0o170000) === t; }
  isFile() { return this.#is(0o100000); }
  isDirectory() { return this.#is(0o040000); }
  isSymbolicLink() { return this.#is(0o120000); }
  isCharacterDevice() { return this.#is(0o020000); }
  isBlockDevice() { return this.#is(0o060000); }
  isFIFO() { return this.#is(0o010000); }
  isSocket() { return this.#is(0o140000); }
}
export class Stats extends StatsBase {
  declare dev: number; declare ino: number; declare mode: number; declare nlink: number; declare uid: number; declare gid: number;
  declare rdev: number; declare size: number; declare blksize: number; declare blocks: number;
  atimeMs: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number;
  atime: Date; mtime: Date; ctime: Date; birthtime: Date;
  constructor(s: FsStat) {
    super();
    const [uid, gid] = sys().ownerOf(s.dev, s.kind);
    this.dev = Number(s.dev); this.mode = (S_IF[s.kind] ?? 0) | (s.mode & 0o7777); this.nlink = s.nlink; this.uid = uid; this.gid = gid;
    this.rdev = 0; this.blksize = 4096; this.ino = Number(s.ino); this.size = Number(s.size); this.blocks = s.blocks !== undefined ? Number(s.blocks) : Math.ceil(this.size / 512);
    this.mtimeMs = Number(s.mtimeNs) / 1e6;
    this.atimeMs = s.atimeNs !== undefined ? Number(s.atimeNs) / 1e6 : this.mtimeMs;
    this.ctimeMs = s.ctimeNs !== undefined ? Number(s.ctimeNs) / 1e6 : this.mtimeMs;
    this.birthtimeMs = s.btimeNs !== undefined ? Number(s.btimeNs) / 1e6 : this.mtimeMs;
    this.atime = new Date(this.atimeMs); this.mtime = new Date(this.mtimeMs); this.ctime = new Date(this.ctimeMs); this.birthtime = new Date(this.birthtimeMs);
  }
}
export class BigIntStats extends StatsBase {
  declare dev: bigint; declare ino: bigint; declare mode: bigint; declare nlink: bigint; declare uid: bigint; declare gid: bigint;
  declare rdev: bigint; declare size: bigint; declare blksize: bigint; declare blocks: bigint;
  atimeMs: bigint; mtimeMs: bigint; ctimeMs: bigint; birthtimeMs: bigint; atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; birthtimeNs: bigint;
  atime: Date; mtime: Date; ctime: Date; birthtime: Date;
  constructor(s: FsStat) {
    super();
    const [uid, gid] = sys().ownerOf(s.dev, s.kind);
    this.dev = s.dev; this.mode = BigInt((S_IF[s.kind] ?? 0) | (s.mode & 0o7777)); this.nlink = BigInt(s.nlink); this.uid = BigInt(uid); this.gid = BigInt(gid);
    this.rdev = 0n; this.blksize = 4096n; this.ino = s.ino; this.size = s.size; this.blocks = s.blocks ?? (s.size + 511n) / 512n;
    this.mtimeNs = s.mtimeNs; this.atimeNs = s.atimeNs ?? s.mtimeNs; this.ctimeNs = s.ctimeNs ?? s.mtimeNs; this.birthtimeNs = s.btimeNs ?? s.mtimeNs;
    this.atimeMs = this.atimeNs / 1000000n; this.mtimeMs = this.mtimeNs / 1000000n; this.ctimeMs = this.ctimeNs / 1000000n; this.birthtimeMs = this.birthtimeNs / 1000000n;
    this.atime = new Date(Number(this.atimeMs)); this.mtime = new Date(Number(this.mtimeMs)); this.ctime = new Date(Number(this.ctimeMs)); this.birthtime = new Date(Number(this.birthtimeMs));
  }
}
const makeStats = (s: FsStat, bigint?: boolean) => (bigint ? new BigIntStats(s) : new Stats(s));

export class Dirent {
  name: string; parentPath: string; #kind: string;
  constructor(name: string, parentPath: string, kind: string) { this.name = name; this.parentPath = parentPath; this.#kind = kind; }
  get path(): string { return this.parentPath; }
  isFile() { return this.#kind === "regular"; }
  isDirectory() { return this.#kind === "directory"; }
  isSymbolicLink() { return this.#kind === "symlink"; }
  isCharacterDevice() { return this.#kind === "character-device"; }
  isBlockDevice() { return this.#kind === "block-device"; }
  isFIFO() { return this.#kind === "fifo"; }
  isSocket() { return this.#kind === "socket"; }
}

export class StatFs {
  type: number; bsize: number; blocks: number; bfree: number; bavail: number; files: number; ffree: number;
  constructor(f: { fsType: string; blockSize: number; blocks: bigint; free: bigint; available: bigint; files: bigint; filesFree: bigint }) {
    const TYPES: Record<string, number> = { memfs: 0x01021994, devfs: 0x1373, httpfs: 0x48544653, opfsfs: 0x4f504653, cloudfs: 0x434c4653, hostfs: 0x48534653, proc: 0x9fa0 };
    this.type = TYPES[f.fsType] ?? 0; this.bsize = f.blockSize; this.blocks = Number(f.blocks); this.bfree = Number(f.free); this.bavail = Number(f.available);
    this.files = Number(f.files); this.ffree = Number(f.filesFree);
  }
}

// ---- open files ----

interface Open {
  desc: FsDescriptor; path: string; flags: number; append: boolean; readable: boolean; writable: boolean; position: number | null;
  /**
   * For a file this process opened (not for appending), its position kept here: `logical` is the file's own position as
   * Node has it, `actual` where the kernel's offset is. A read or write at a given position then costs one call when it
   * follows on from the last (two when it does not), where seeking there and back took three or four; one at the file's
   * position likewise. Given up (`settle`) once anything else may move the kernel's offset: the descriptor handed out.
   */
  lazy?: { logical: bigint; actual: bigint };
}
/** Node's descriptor numbers: 0 to 2 are the process's standard ones, the rest this table's. */
const files = new Map<number, Open>();
function newFd(o: Open): number {
  let fd = 3;
  while (files.has(fd)) fd++;
  files.set(fd, o);
  return fd;
}
function fdOf(fd: unknown, syscall: string): Open {
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) throw argType("fd", "of type number", fd);
  const f = files.get(fd);
  if (f) return f;
  const std = fd <= 2 ? sys().stdio[fd] : undefined;
  if (std) { const o: Open = { desc: std, path: `/dev/fd/${fd}`, flags: fd === 0 ? 0 : 1, append: false, readable: fd === 0, writable: fd !== 0, position: null }; return o; }
  throw sysError("EBADF", syscall);
}
/** The descriptor behind a Node fd (for fs streams and process.stdin). */
export function descriptorOf(fd: number): FsDescriptor | undefined {
  const f = files.get(fd);
  if (f) settle(f);
  return f?.desc ?? (fd <= 2 ? sys().stdio[fd] : undefined);
}
/** Puts the kernel's offset where the file's position is and stops keeping it here (see Open.lazy). */
function settle(f: Open): void {
  if (!f.lazy) return;
  if (f.lazy.actual !== f.lazy.logical) f.desc.seek(f.lazy.logical, "set");
  f.lazy = undefined;
}
/** A descriptor the process was given at its start (3 and up, by exec or posix_spawn: lib/child_process.ts), under its number. */
export function adoptFd(fd: number, desc: FsDescriptor): void {
  files.set(fd, { desc, path: `/dev/fd/${fd}`, flags: FsOpenFlags.read | FsOpenFlags.write, append: false, readable: true, writable: true, position: null });
}

function need<T>(r: Result<T, FsErrno>, syscall: string, path?: string, dest?: string): T {
  if (!r.ok) throw sysError(r.error, syscall, path, dest);
  return r.value;
}
export function toPath(p: unknown, name = "path"): string {
  if (typeof p === "string") { if (p.includes("\0")) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument '${name}' must be a string, Uint8Array, or URL without null bytes. Received ${JSON.stringify(p)}`, TypeError); return p; }
  if (p instanceof URL) {
    if (p.protocol !== "file:") throw nodeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file", TypeError);
    return decodeURIComponent(p.pathname);
  }
  if (p instanceof Uint8Array) return new TextDecoder().decode(p);
  throw argType(name, "of type string or an instance of Buffer or URL", p);
}
const walk = (path: string) => sys().walk(path);
const root = () => sys().root;

function flagsOf(flags: string | number | undefined, syscall: string): { fs: number; append: boolean; readable: boolean; writable: boolean } {
  if (typeof flags === "number") {
    const acc = flags & 3;
    let fs = (acc !== 1 ? FsOpenFlags.read : 0) | (acc !== 0 ? FsOpenFlags.write : 0);
    if (flags & constants.O_CREAT) fs |= FsOpenFlags.create;
    if (flags & constants.O_EXCL) fs |= FsOpenFlags.exclusive;
    if (flags & constants.O_TRUNC) fs |= FsOpenFlags.truncate;
    if (flags & constants.O_APPEND) fs |= FsOpenFlags.append;
    if (flags & constants.O_DIRECTORY) fs |= FsOpenFlags.directory;
    if (flags & constants.O_NOFOLLOW) fs |= FsOpenFlags.nofollow;
    if (flags & constants.O_NONBLOCK) fs |= FsOpenFlags.nonblock;
    return { fs, append: (flags & constants.O_APPEND) !== 0, readable: acc !== 1, writable: acc !== 0 };
  }
  const f = flags ?? "r";
  const plus = f.includes("+"), x = f.includes("x");
  switch (f.replace(/[sx+]/g, "")) {
    case "r": return { fs: FsOpenFlags.read | (plus ? FsOpenFlags.write : 0), append: false, readable: true, writable: plus };
    case "w": return { fs: FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate | (plus ? FsOpenFlags.read : 0) | (x ? FsOpenFlags.exclusive : 0), append: false, readable: plus, writable: true };
    case "a": return { fs: FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.append | (plus ? FsOpenFlags.read : 0) | (x ? FsOpenFlags.exclusive : 0), append: true, readable: plus, writable: true };
  }
  void syscall;
  throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'flags' is invalid. Received '${f}'`, TypeError);
}
function modeOf(mode: unknown, def: number): number {
  if (mode === undefined || mode === null) return def;
  if (typeof mode === "string") { if (!/^[0-7]+$/.test(mode)) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received '${mode}'`, TypeError); return parseInt(mode, 8); }
  if (typeof mode !== "number") throw argType("mode", "of type number", mode);
  return mode;
}
function openDesc(path: string, flags: string | number | undefined, mode: unknown, syscall = "open"): Open {
  const f = flagsOf(flags, syscall);
  const desc = need(root().openAt(walk(path), f.fs, modeOf(mode, 0o666) & ~sys().umask & 0o7777), syscall, path);
  return { desc, path, flags: f.fs, append: f.append, readable: f.readable, writable: f.writable, position: null, ...(f.append ? {} : { lazy: { logical: 0n, actual: 0n } }) };
}
function readAll(desc: FsDescriptor, hint: number, path?: string): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const want = hint > total ? Math.min(CHUNK, hint - total + 1) : CHUNK;
    const r = need(sys().again(() => desc.read(want)), "read", path);
    if (r.length === 0) break;
    parts.push(r);
    total += r.length;
    // A regular file (a size hint) that gave less than was asked has no more: one call fewer than reading to the empty read.
    if (hint > 0 && r.length < want && total >= hint) break;
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function toBytes(data: unknown, encoding?: string): Uint8Array {
  if (typeof data === "string") return encodeText(data, encoding);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw argType("data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
}
const encodingOf = (o: unknown): string | undefined => (typeof o === "string" ? o : (o as { encoding?: string | null } | null | undefined)?.encoding ?? undefined);
const asBuffer = (b: Uint8Array) => Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength);
/** Reads at `position` without moving the file's own position (pread), or at the file's position (null). */
function readAt(f: Open, len: number, position: number | bigint | null | undefined, syscall: string): Uint8Array {
  const lazy = f.lazy;
  if (lazy) {
    const given = position !== null && position !== undefined && Number(position) >= 0;
    const at = given ? BigInt(position) : lazy.logical;
    if (lazy.actual !== at) { need(f.desc.seek(at, "set"), syscall); lazy.actual = at; }
    const r = need(sys().again(() => f.desc.read(len)), syscall);
    lazy.actual = at + BigInt(r.length);
    if (!given) lazy.logical = lazy.actual;
    return r;
  }
  if (position === null || position === undefined || Number(position) < 0) return need(sys().again(() => f.desc.read(len)), syscall);
  const here = need(f.desc.seek(0n, "cur"), syscall);
  need(f.desc.seek(BigInt(position), "set"), syscall);
  try { return need(sys().again(() => f.desc.read(len)), syscall); } finally { f.desc.seek(here, "set"); }
}
function writeAt(f: Open, bytes: Uint8Array, position: number | bigint | null | undefined, syscall: string): number {
  const lazy = f.lazy;
  if (lazy) {
    const given = position !== null && position !== undefined;
    const at = given ? BigInt(position) : lazy.logical;
    if (lazy.actual !== at) { need(f.desc.seek(at, "set"), syscall); lazy.actual = at; }
    try { writeAllSync(f.desc, bytes, syscall); } catch (e) { f.lazy = undefined; f.desc.seek(lazy.logical, "set"); throw e; }
    lazy.actual = at + BigInt(bytes.length);
    if (!given) lazy.logical = lazy.actual;
    return bytes.length;
  }
  if (position === null || position === undefined || f.append) { writeAllSync(f.desc, bytes, syscall); return bytes.length; }
  const here = need(f.desc.seek(0n, "cur"), syscall);
  need(f.desc.seek(BigInt(position), "set"), syscall);
  try { writeAllSync(f.desc, bytes, syscall); } finally { f.desc.seek(here, "set"); }
  return bytes.length;
}
function statOf(path: string, syscall: string, follow: boolean): Result<FsStat, FsErrno> {
  return follow ? root().statAt(walk(path)) : root().lstatAt(walk(path));
}
const absolute = (p: string) => sys().abs(p);
function checkAccess(path: string, mode: number, syscall = "access"): void {
  const st = need(root().statAt(walk(path)), syscall, path);
  if (mode === F_OK) return;
  const bits = userBits(st.mode, st.dev, st.kind, undefined, sys().groups);
  if ((mode & R_OK && !(bits & 4)) || (mode & W_OK && !(bits & 2)) || (mode & X_OK && !(bits & 1))) throw sysError("EACCES", syscall, path);
}

// ---- the synchronous calls ----

export const sync = {
  existsSync(p: unknown): boolean {
    try { return root().statAt(walk(toPath(p))).ok; } catch { return false; }
  },
  accessSync(p: PathLike, mode = F_OK): void { checkAccess(toPath(p), mode); },
  statSync(p: PathLike, o?: { bigint?: boolean; throwIfNoEntry?: boolean }): Stats | BigIntStats | undefined {
    const path = toPath(p);
    const r = statOf(path, "stat", true);
    if (!r.ok && r.error === "noent" && o?.throwIfNoEntry === false) return undefined;
    return makeStats(need(r, "stat", path), o?.bigint);
  },
  lstatSync(p: PathLike, o?: { bigint?: boolean; throwIfNoEntry?: boolean }): Stats | BigIntStats | undefined {
    const path = toPath(p);
    const r = statOf(path, "lstat", false);
    if (!r.ok && r.error === "noent" && o?.throwIfNoEntry === false) return undefined;
    return makeStats(need(r, "lstat", path), o?.bigint);
  },
  fstatSync(fd: number, o?: { bigint?: boolean }): Stats | BigIntStats { return makeStats(need(fdOf(fd, "fstat").desc.stat(), "fstat"), o?.bigint); },
  statfsSync(p: PathLike): StatFs {
    const path = toPath(p);
    const f = openDesc(path, "r", 0, "statfs");
    try { return new StatFs(need(f.desc.statFs(), "statfs", path)); } finally { f.desc.drop(); }
  },
  openSync(p: PathLike, flags?: string | number, mode?: string | number): number { return newFd(openDesc(toPath(p), flags, mode)); },
  closeSync(fd: number): void {
    const f = files.get(fd);
    if (!f) { if (typeof fd === "number" && fd >= 0 && fd <= 2) return; throw sysError("EBADF", "close"); }
    files.delete(fd);
    f.desc.drop();
  },
  readSync(fd: number, buffer: ArrayBufferView, offsetOrOptions?: number | { offset?: number; length?: number; position?: number | bigint | null }, length?: number, position?: number | bigint | null): number {
    const f = fdOf(fd, "read");
    let offset = 0;
    if (offsetOrOptions !== null && typeof offsetOrOptions === "object") ({ offset = 0, length = buffer.byteLength - offset, position = null } = offsetOrOptions);
    else offset = offsetOrOptions ?? 0;
    length ??= buffer.byteLength - offset;
    if (length === 0) return 0;
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (offset < 0 || offset + length > bytes.length) throw nodeError("ERR_OUT_OF_RANGE", `The value of "length" is out of range. It must be <= ${bytes.length - offset}. Received ${length}`, RangeError);
    const r = readAt(f, Math.min(length, CHUNK), position, "read");
    bytes.set(r, offset);
    return r.length;
  },
  writeSync(fd: number, data: unknown, a?: unknown, b?: unknown, c?: unknown): number {
    const f = fdOf(fd, "write");
    if (typeof data === "string") return writeAt(f, encodeText(data, typeof b === "string" ? b : undefined), typeof a === "number" ? a : null, "write");
    const raw = toBytes(data);
    let offset: number, length: number, position: number | null;
    if (a !== null && typeof a === "object") {
      const o = a as { offset?: number; length?: number; position?: number | null };
      offset = o.offset ?? 0; length = o.length ?? raw.length - offset; position = o.position ?? null;
    } else { offset = typeof a === "number" ? a : 0; length = typeof b === "number" ? b : raw.length - offset; position = typeof c === "number" ? c : null; }
    return writeAt(f, raw.subarray(offset, offset + length), position, "write");
  },
  readvSync(fd: number, buffers: ArrayBufferView[], position?: number | null): number {
    let total = 0;
    for (const b of buffers) {
      const n = sync.readSync(fd, b, 0, b.byteLength, position === null || position === undefined ? null : position + total);
      total += n;
      if (n < b.byteLength) break;
    }
    return total;
  },
  writevSync(fd: number, buffers: ArrayBufferView[], position?: number | null): number {
    let total = 0;
    for (const b of buffers) total += sync.writeSync(fd, b, 0, b.byteLength, position === null || position === undefined ? null : position + total);
    return total;
  },
  readFileSync(p: PathLike | number, o?: string | { encoding?: string | null; flag?: string }): string | Buffer {
    const enc = encodingOf(o);
    let bytes: Uint8Array;
    if (typeof p === "number") { const f = fdOf(p, "read"); settle(f); bytes = readAll(f.desc, 0); }
    else {
      const path = toPath(p);
      const f = openDesc(path, (o as { flag?: string } | undefined)?.flag ?? "r", 0);
      try {
        const st = f.desc.stat();
        if (st.ok && st.value.kind === "directory") throw sysError("EISDIR", "read");
        bytes = readAll(f.desc, st.ok && st.value.kind === "regular" ? Number(st.value.size) : 0, path);
      } finally { f.desc.drop(); }
    }
    const b = asBuffer(bytes);
    return enc ? b.toString(enc) : b;
  },
  writeFileSync(p: PathLike | number, data: unknown, o?: string | { encoding?: string; mode?: number; flag?: string }): void {
    const bytes = toBytes(data, encodingOf(o));
    if (typeof p === "number") { const f = fdOf(p, "write"); settle(f); writeAllSync(f.desc, bytes); return; }
    const path = toPath(p);
    const f = openDesc(path, (o as { flag?: string } | undefined)?.flag ?? "w", (o as { mode?: number } | undefined)?.mode ?? 0o666);
    try { writeAllSync(f.desc, bytes); } finally { f.desc.drop(); }
  },
  appendFileSync(p: PathLike | number, data: unknown, o?: string | { encoding?: string; mode?: number; flag?: string }): void {
    sync.writeFileSync(p, data, { ...(typeof o === "string" ? { encoding: o } : o), flag: (o as { flag?: string } | undefined)?.flag ?? "a" });
  },
  readdirSync(p: PathLike, o?: string | { withFileTypes?: boolean; encoding?: string; recursive?: boolean }): (string | Buffer | Dirent)[] {
    const path = toPath(p);
    const opts = typeof o === "object" && o !== null ? o : { encoding: o };
    const list = (dir: string, rel: string): (string | Dirent)[] => {
      const f = openDesc(dir, "r", 0, "scandir");
      let entries;
      try { entries = need(f.desc.readDir(), "scandir", dir); } finally { f.desc.drop(); }
      const out: (string | Dirent)[] = [];
      for (const e of entries) {
        if (e.name === "." || e.name === "..") continue;
        const name = rel ? `${rel}/${e.name}` : e.name;
        out.push(opts.withFileTypes ? new Dirent(e.name, rel ? `${path}/${rel}` : path, e.kind) : name);
        if (opts.recursive && e.kind === "directory") out.push(...list(`${dir}/${e.name}`, name));
      }
      return out;
    };
    const out = list(path, "");
    return opts.encoding === "buffer" && !opts.withFileTypes ? out.map((n) => Buffer.from(n as string)) : out;
  },
  opendirSync(p: PathLike, o?: { bufferSize?: number; recursive?: boolean }): Dir {
    const path = toPath(p);
    return new Dir(path, sync.readdirSync(path, { withFileTypes: true, ...(o?.recursive ? { recursive: true } : {}) }) as Dirent[]);
  },
  mkdirSync(p: PathLike, o?: number | string | { recursive?: boolean; mode?: number | string }): string | undefined {
    const path = toPath(p);
    const recursive = typeof o === "object" && o !== null && !!o.recursive;
    const mode = modeOf(typeof o === "object" && o !== null ? o.mode : o, 0o777) & ~sys().umask & 0o7777;
    if (!recursive) { need(root().createDirAt(walk(path), mode), "mkdir", path); return undefined; }
    // From the whole path back, as Node does: one call when the parent is there, and the directories above (which may be
    // mount points, where making one says EBUSY) not touched unless they are missing.
    const make = (dir: string): string | undefined => {
      const r = root().createDirAt(walk(dir), mode);
      if (r.ok) return dir;
      if (r.error === "exist" || r.error === "busy") {
        const st = root().statAt(walk(dir));
        if (st.ok && st.value.kind === "directory") return undefined;
        throw sysError(dir === abs ? "EEXIST" : "ENOTDIR", "mkdir", path);
      }
      if (r.error !== "noent" || dir === "/") throw sysError(r.error, "mkdir", path);
      const first = make(dir.slice(0, dir.lastIndexOf("/")) || "/");
      const again = root().createDirAt(walk(dir), mode);
      if (!again.ok && again.error !== "exist") throw sysError(again.error, "mkdir", path);
      return first ?? (again.ok ? dir : undefined);
    };
    const abs = absolute(path);
    return make(abs);
  },
  mkdtempSync(prefix: string, o?: string | { encoding?: string }): string {
    void o;
    for (let tries = 0; tries < 100; tries++) {
      const path = `${toPath(prefix, "prefix")}${randomName(6)}`;
      const r = root().createDirAt(walk(path), 0o700);
      if (r.ok) return path;
      if (r.error !== "exist") throw sysError(r.error, "mkdtemp", `${prefix}XXXXXX`);
    }
    throw sysError("EEXIST", "mkdtemp", `${prefix}XXXXXX`);
  },
  rmdirSync(p: PathLike, o?: { recursive?: boolean }): void {
    const path = toPath(p);
    if (o?.recursive) { sync.rmSync(path, { recursive: true, force: true }); return; }
    need(root().removeDirAt(walk(path)), "rmdir", path);
  },
  rmSync(p: PathLike, o?: { recursive?: boolean; force?: boolean }): void {
    const path = toPath(p);
    const r = root().lstatAt(walk(path));
    if (!r.ok) { if (r.error === "noent" && o?.force) return; throw sysError(r.error, "rm", path); }
    if (r.value.kind !== "directory") { need(root().unlinkAt(walk(path)), "rm", path); return; }
    if (!o?.recursive) throw nodeError("ERR_FS_EISDIR", `Path is a directory: rm returned EISDIR (is a directory) ${path}`, Error);
    for (const name of sync.readdirSync(path) as string[]) sync.rmSync(`${path}/${name}`, o);
    need(root().removeDirAt(walk(path)), "rm", path);
  },
  unlinkSync(p: PathLike): void { const path = toPath(p); need(root().unlinkAt(walk(path)), "unlink", path); },
  renameSync(a: PathLike, b: PathLike): void {
    const from = toPath(a, "oldPath"), to = toPath(b, "newPath");
    need(root().renameAt(walk(from), walk(to)), "rename", from, to);
  },
  copyFileSync(a: PathLike, b: PathLike, mode = 0): void {
    const from = toPath(a, "src"), to = toPath(b, "dest");
    const src = openDesc(from, "r", 0, "copyfile");
    try {
      const st = need(src.desc.stat(), "copyfile", from, to);
      if (st.kind === "directory") throw sysError("EISDIR", "copyfile", from, to);
      const bytes = readAll(src.desc, Number(st.size), from);
      const dst = (() => {
        try { return openDesc(to, mode & constants.COPYFILE_EXCL ? "wx" : "w", st.mode & 0o777, "copyfile"); } catch (e) {
          throw Object.assign(sysError((e as { code: string }).code, "copyfile", from, to));
        }
      })();
      try { writeAllSync(dst.desc, bytes, "copyfile"); } finally { dst.desc.drop(); }
    } finally { src.desc.drop(); }
  },
  cpSync(a: PathLike, b: PathLike, o: { recursive?: boolean; force?: boolean; errorOnExist?: boolean; filter?: (s: string, d: string) => boolean; dereference?: boolean } = {}): void {
    const from = toPath(a, "src"), to = toPath(b, "dest");
    if (o.filter && !o.filter(from, to)) return;
    const st = need(o.dereference ? root().statAt(walk(from)) : root().lstatAt(walk(from)), "cp", from);
    if (st.kind === "directory") {
      if (!o.recursive) throw nodeError("ERR_FS_EISDIR", `Recursive option is required to copy a directory: ${from}`);
      sync.mkdirSync(to, { recursive: true });
      for (const name of sync.readdirSync(from) as string[]) sync.cpSync(`${from}/${name}`, `${to}/${name}`, o);
    } else if (st.kind === "symlink") {
      const target = sync.readlinkSync(from) as string;
      if (sync.existsSync(to) || root().lstatAt(walk(to)).ok) { if (o.force === false) return; sync.unlinkSync(to); }
      sync.symlinkSync(target, to);
    } else {
      if (root().lstatAt(walk(to)).ok) {
        if (o.errorOnExist && o.force === false) throw nodeError("ERR_FS_CP_EEXIST", `Target already exists: cp returned EEXIST (${to} already exists)`);
        if (o.force === false) return;
      }
      sync.copyFileSync(from, to);
    }
  },
  realpathSync: Object.assign((p: PathLike, o?: string | { encoding?: string }): string | Buffer => {
    const path = toPath(p);
    const r = root().realPathAt(walk(path));
    let out: string;
    if (r.ok) out = r.value.startsWith("/") ? r.value : `/${r.value}`;
    else if (r.error === "nosys") { need(root().statAt(walk(path)), "realpath", path); out = absolute(path); }
    else throw sysError(r.error, "realpath", path);
    return encodingOf(o) === "buffer" ? Buffer.from(out) : out;
  }, { native: undefined as unknown as (p: PathLike, o?: unknown) => string | Buffer }),
  readlinkSync(p: PathLike, o?: string | { encoding?: string }): string | Buffer {
    const path = toPath(p);
    const r = root().readLinkAt(walk(path));
    if (!r.ok) throw sysError(r.error === "link" || r.error === "inval" ? "EINVAL" : r.error, "readlink", path);
    return encodingOf(o) === "buffer" ? Buffer.from(r.value.target) : r.value.target;
  },
  symlinkSync(target: PathLike, p: PathLike): void {
    const path = toPath(p), to = toPath(target, "target");
    need(root().symlinkAt(to, walk(path)), "symlink", to, path);
  },
  linkSync(a: PathLike, b: PathLike): void {
    const from = toPath(a, "existingPath"), to = toPath(b, "newPath");
    need(root().linkAt(walk(from), walk(to)), "link", from, to);
  },
  chmodSync(p: PathLike, mode: number | string): void { const path = toPath(p); need(root().setModeAt(walk(path), modeOf(mode, 0)), "chmod", path); },
  lchmodSync(p: PathLike, mode: number | string): void { sync.chmodSync(p, mode); },
  fchmodSync(fd: number, mode: number | string): void { const f = fdOf(fd, "fchmod"); need(root().setModeAt(walk(f.path), modeOf(mode, 0)), "fchmod"); },
  chownSync(p: PathLike, uid: number, gid: number): void {
    const path = toPath(p);
    const st = need(root().statAt(walk(path)), "chown", path);
    const [ou, og] = sys().ownerOf(st.dev, st.kind);
    if ((uid !== -1 && uid !== ou) || (gid !== -1 && gid !== og && !sys().groups.includes(gid))) throw sysError("EPERM", "chown", path);
  },
  lchownSync(p: PathLike, uid: number, gid: number): void { sync.chownSync(p, uid, gid); },
  fchownSync(fd: number, uid: number, gid: number): void { sync.chownSync(fdOf(fd, "fchown").path, uid, gid); },
  utimesSync(p: PathLike, atime: number | string | Date, mtime: number | string | Date): void {
    const path = toPath(p);
    need(root().setTimesAt(walk(path), timeNs(atime), timeNs(mtime), true), "utime", path);
  },
  lutimesSync(p: PathLike, atime: number | string | Date, mtime: number | string | Date): void {
    const path = toPath(p);
    need(root().setTimesAt(walk(path), timeNs(atime), timeNs(mtime), false), "lutime", path);
  },
  futimesSync(fd: number, atime: number | string | Date, mtime: number | string | Date): void { sync.utimesSync(fdOf(fd, "futime").path, atime, mtime); },
  truncateSync(p: PathLike, len = 0): void {
    const path = toPath(p);
    const f = openDesc(path, "r+", 0, "open");
    try { need(f.desc.setSize(BigInt(len)), "ftruncate"); } finally { f.desc.drop(); }
  },
  ftruncateSync(fd: number, len = 0): void { need(fdOf(fd, "ftruncate").desc.setSize(BigInt(len)), "ftruncate"); },
  fsyncSync(fd: number): void { syncFd(fdOf(fd, "fsync"), false); },
  fdatasyncSync(fd: number): void { syncFd(fdOf(fd, "fdatasync"), false); },
  globSync(pattern: string | string[], o: { cwd?: string; exclude?: (p: string) => boolean; withFileTypes?: boolean } = {}): (string | Dirent)[] {
    return glob(Array.isArray(pattern) ? pattern : [pattern], o);
  },
};
(sync.realpathSync as { native: unknown }).native = sync.realpathSync;

function syncFd(f: Open, all: boolean): void {
  try { need(f.desc.sync(all), "fsync"); } catch (e) { if (!(e instanceof Error && /no-such-method|nosys/.test(String((e as { status?: string }).status ?? e.message)))) throw e; }
}
function timeNs(t: number | string | Date): bigint {
  const s = t instanceof Date ? t.getTime() / 1000 : typeof t === "string" ? Number(t) : t;
  if (!Number.isFinite(s)) return BigInt(Date.now()) * 1000000n;
  return BigInt(Math.round(s * 1e9));
}
function randomName(n: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

/** `a{b,c}d` as `abd` and `acd`, braces within braces too. */
function braces(p: string): string[] {
  const open = p.indexOf("{");
  if (open < 0) return [p];
  const parts: string[] = [];
  let depth = 0, from = open + 1, end = -1;
  for (let i = open; i < p.length && end < 0; i++) {
    if (p[i] === "{") depth++;
    else if (p[i] === "}" && --depth === 0) end = i;
    if (end >= 0 || (p[i] === "," && depth === 1)) { parts.push(p.slice(from, i)); from = i + 1; }
  }
  if (end < 0 || parts.length < 2) return braces(p.slice(open + 1)).map((r) => p.slice(0, open + 1) + r);
  const rest = braces(p.slice(end + 1));
  return parts.flatMap(braces).flatMap((x) => rest.map((r) => p.slice(0, open) + x + r));
}
/** fs.globSync and fs.glob: `*`, `?`, `[...]` within a name, `{a,b}`, and `**` across directories (but hidden ones, as Node's). */
function glob(patterns: string[], o: { cwd?: string; exclude?: (p: string) => boolean; withFileTypes?: boolean }): (string | Dirent)[] {
  const cwd = o.cwd ? toPath(o.cwd) : sys().cwd;
  const out = new Set<string>();
  let lead = "";
  const toRe = (seg: string) => new RegExp(`^${seg.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
  const visit = (dir: string, rel: string, segs: string[]) => {
    if (segs.length === 0) { if (rel && !o.exclude?.(rel)) out.add(lead + rel); return; }
    const [seg, ...rest] = segs as [string, ...string[]];
    if (seg === "**") {
      visit(dir, rel, rest);
      let entries: Dirent[];
      try { entries = sync.readdirSync(dir || "/", { withFileTypes: true }) as Dirent[]; } catch { return; }
      for (const e of entries) {
        const next = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory() && !e.name.startsWith(".") && !o.exclude?.(next)) visit(`${dir}/${e.name}`, next, segs);
      }
      return;
    }
    if (!/[*?[]/.test(seg)) { const next = `${dir}/${seg}`; if (sync.existsSync(next)) visit(next, rel ? `${rel}/${seg}` : seg, rest); return; }
    let names: string[];
    try { names = sync.readdirSync(dir || "/") as string[]; } catch { return; }
    const re = toRe(seg);
    for (const name of names) if (re.test(name) && (!name.startsWith(".") || seg.startsWith("."))) visit(`${dir}/${name}`, rel ? `${rel}/${name}` : name, rest);
  };
  for (const p of patterns.flatMap(braces)) {
    lead = p.startsWith("/") ? "/" : "";
    visit(lead ? "" : cwd, "", p.split("/").filter((seg) => seg && seg !== "."));
  }
  const list = [...out];
  if (!o.withFileTypes) return list;
  return list.map((rel) => {
    const full = rel.startsWith("/") ? rel : `${cwd}/${rel}`;
    const st = root().lstatAt(walk(full));
    const slash = full.lastIndexOf("/");
    return new Dirent(full.slice(slash + 1), full.slice(0, slash) || "/", st.ok ? st.value.kind : "unknown");
  });
}

/** fs.Dir: the entries of a directory, read once at opening. */
export class Dir {
  readonly path: string;
  #entries: Dirent[];
  #closed = false;
  constructor(path: string, entries: Dirent[]) { this.path = path; this.#entries = entries; }
  readSync(): Dirent | null {
    if (this.#closed) throw nodeError("ERR_DIR_CLOSED", "Directory handle was closed");
    return this.#entries.shift() ?? null;
  }
  read(cb?: Cb<Dirent | null>): Promise<Dirent | null> | void {
    if (cb) { let v: Dirent | null = null, e: Error | null = null; try { v = this.readSync(); } catch (x) { e = x as Error; } loop.defer(() => cb(e, v)); return; }
    return Promise.resolve().then(() => this.readSync());
  }
  closeSync(): void { if (this.#closed) throw nodeError("ERR_DIR_CLOSED", "Directory handle was closed"); this.#closed = true; }
  close(cb?: Cb): Promise<void> | void {
    if (cb) { let e: Error | null = null; try { this.closeSync(); } catch (x) { e = x as Error; } loop.defer(() => cb(e)); return; }
    return Promise.resolve().then(() => this.closeSync());
  }
  async *entries(): AsyncGenerator<Dirent> { for (let d = this.readSync(); d; d = this.readSync()) yield d; this.#closed = true; }
  [Symbol.asyncIterator](): AsyncGenerator<Dirent> { return this.entries(); }
  [Symbol.dispose](): void { if (!this.#closed) this.closeSync(); }
  async [Symbol.asyncDispose](): Promise<void> { if (!this.#closed) this.closeSync(); }
}

// ---- callbacks and promises, made from the synchronous calls ----

/** The callback form of a synchronous call: the callback comes last and is called at the loop's next turn. */
function callbackOf(name: string, fn: (...a: unknown[]) => unknown, results?: (r: unknown, args: unknown[]) => unknown[]): (...a: unknown[]) => void {
  const f = function (...args: unknown[]) {
    const cb = args.pop();
    if (typeof cb !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", `The "cb" argument must be of type function. Received ${cb === undefined ? "undefined" : typeof cb}`, TypeError);
    let r: unknown, err: Error | null = null;
    try { r = fn(...args); } catch (e) { err = e as Error; }
    loop.defer(() => (err ? cb(err) : results ? cb(null, ...results(r, args)) : cb(null, r)));
  };
  Object.defineProperty(f, "name", { value: name });
  return f;
}

/** fs/promises' FileHandle. */
export class FileHandle extends EventEmitter {
  #fd: number;
  constructor(fd: number) { super(); this.#fd = fd; }
  get fd(): number { return this.#fd; }
  async close(): Promise<void> { if (this.#fd >= 0) { const fd = this.#fd; this.#fd = -1; sync.closeSync(fd); this.emit("close"); } }
  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }
  async read(buffer?: ArrayBufferView | { buffer?: ArrayBufferView; offset?: number; length?: number; position?: number | null }, offset?: number, length?: number, position?: number | null): Promise<{ bytesRead: number; buffer: ArrayBufferView }> {
    if (!buffer || !ArrayBuffer.isView(buffer)) {
      const o = (buffer ?? {}) as { buffer?: ArrayBufferView; offset?: number; length?: number; position?: number | null };
      buffer = o.buffer ?? Buffer.alloc(16384);
      ({ offset, length, position } = o);
    }
    const b = buffer;
    const bytesRead = sync.readSync(this.#fd, b, offset ?? 0, length ?? b.byteLength - (offset ?? 0), position ?? null);
    return { bytesRead, buffer: b };
  }
  async write(data: unknown, a?: unknown, b?: unknown, c?: unknown): Promise<{ bytesWritten: number; buffer: unknown }> {
    return { bytesWritten: sync.writeSync(this.#fd, data, a, b, c), buffer: data };
  }
  async readv(buffers: ArrayBufferView[], position?: number | null) { return { bytesRead: sync.readvSync(this.#fd, buffers, position), buffers }; }
  async writev(buffers: ArrayBufferView[], position?: number | null) { return { bytesWritten: sync.writevSync(this.#fd, buffers, position), buffers }; }
  async readFile(o?: string | { encoding?: string | null }) { return sync.readFileSync(this.#fd, o as string); }
  async writeFile(data: unknown, o?: string | { encoding?: string }) { sync.writeFileSync(this.#fd, data, o); }
  async appendFile(data: unknown, o?: string | { encoding?: string }) { sync.writeFileSync(this.#fd, data, o); }
  async stat(o?: { bigint?: boolean }) { return sync.fstatSync(this.#fd, o); }
  async truncate(len = 0) { sync.ftruncateSync(this.#fd, len); }
  async sync() { sync.fsyncSync(this.#fd); }
  async datasync() { sync.fdatasyncSync(this.#fd); }
  async chmod(mode: number | string) { sync.fchmodSync(this.#fd, mode); }
  async chown(uid: number, gid: number) { sync.fchownSync(this.#fd, uid, gid); }
  async utimes(a: number | Date, m: number | Date) { sync.futimesSync(this.#fd, a, m); }
  createReadStream(o: StreamOptions = {}): ReadStream { return new ReadStream(null, { ...o, fd: this as unknown as number }); }
  createWriteStream(o: StreamOptions = {}): WriteStream { return new WriteStream(null, { ...o, fd: this as unknown as number }); }
  async *readLines(o?: StreamOptions): AsyncGenerator<string> {
    const text = sync.readFileSync(this.#fd, { encoding: o?.encoding ?? "utf8" }) as string;
    const lines = text.split(/\r?\n/);
    if (lines[lines.length - 1] === "") lines.pop();
    yield* lines;
  }
  readableWebStream(): ReadableStream<Uint8Array> {
    const bytes = sync.readFileSync(this.#fd) as Buffer;
    return new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
  }
}

// ---- streams ----

interface StreamOptions { flags?: string; encoding?: string; fd?: number | FileHandle; mode?: number; autoClose?: boolean; emitClose?: boolean; start?: number; end?: number; highWaterMark?: number; flush?: boolean }
function fdNumber(fd: number | FileHandle | undefined): number | undefined { return fd instanceof FileHandle ? fd.fd : fd; }

export class ReadStream extends Readable {
  path: string | Buffer | undefined;
  fd: number | null;
  flags: string;
  mode: number;
  start: number | undefined;
  end: number;
  pos: number | undefined;
  bytesRead = 0;
  autoClose: boolean;
  pending = true;
  constructor(path: PathLike | null, o: string | StreamOptions = {}) {
    const opts = typeof o === "string" ? { encoding: o } : o;
    super({ highWaterMark: opts.highWaterMark ?? 64 * 1024, ...(opts.encoding ? { encoding: opts.encoding } : {}), emitClose: opts.emitClose !== false });
    this.path = path === null ? undefined : toPath(path);
    this.fd = fdNumber(opts.fd) ?? null;
    this.flags = opts.flags ?? "r";
    this.mode = opts.mode ?? 0o666;
    this.start = opts.start;
    this.end = opts.end ?? Infinity;
    this.pos = this.start;
    this.autoClose = opts.autoClose !== false;
    if (this.fd === null) {
      loop.nextTick(() => {
        try { this.fd = sync.openSync(this.path as string, this.flags, this.mode); } catch (e) { this.destroy(e as Error); return; }
        this.pending = false;
        this.emit("open", this.fd);
        this.emit("ready");
        if (this.listenerCount("data") || this.readableFlowing || this._readableState.needReadable) this.read(0);
      }, []);
    } else this.pending = false;
  }
  _read(n: number): void {
    if (this.fd === null) { this._readableState.reading = false; return; }
    const want = Math.min(n, this.end === Infinity ? n : this.end - (this.pos ?? this.bytesRead) + 1);
    if (want <= 0) { this.push(null); return; }
    const buf = Buffer.allocUnsafe(Math.min(want, CHUNK));
    let got: number;
    try { got = sync.readSync(this.fd, buf, 0, buf.length, this.pos ?? null); } catch (e) { this.destroy(e as Error); return; }
    if (this.pos !== undefined) this.pos += got;
    this.bytesRead += got;
    this.push(got === 0 ? null : buf.subarray(0, got));
  }
  _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    if (this.fd !== null && this.autoClose) { try { sync.closeSync(this.fd); } catch { /* closed already */ } this.fd = null; }
    cb(err);
  }
  close(cb?: (e?: Error | null) => void): void { if (cb) this.once("close", cb); this.destroy(); }
}

export class WriteStream extends Writable {
  path: string | Buffer | undefined;
  fd: number | null;
  flags: string;
  mode: number;
  start: number | undefined;
  pos: number | undefined;
  bytesWritten = 0;
  autoClose: boolean;
  pending = true;
  constructor(path: PathLike | null, o: string | StreamOptions = {}) {
    const opts = typeof o === "string" ? { encoding: o } : o;
    super({ decodeStrings: true, ...(opts.encoding ? { defaultEncoding: opts.encoding } : {}), emitClose: opts.emitClose !== false, ...(opts.highWaterMark ? { highWaterMark: opts.highWaterMark } : {}) });
    this.path = path === null ? undefined : toPath(path);
    this.fd = fdNumber(opts.fd) ?? null;
    this.flags = opts.flags ?? "w";
    this.mode = opts.mode ?? 0o666;
    this.start = opts.start;
    this.pos = this.start;
    this.autoClose = opts.autoClose !== false;
    if (this.fd === null) {
      try { this.fd = sync.openSync(this.path as string, this.flags, this.mode); } catch (e) { loop.nextTick(() => this.destroy(e as Error), []); return; }
      this.pending = false;
      loop.nextTick(() => { this.emit("open", this.fd); this.emit("ready"); }, []);
    } else this.pending = false;
  }
  _write(chunk: unknown, _enc: string, cb: (e?: Error | null) => void): void {
    if (this.fd === null) { cb(sysError("EBADF", "write")); return; }
    try {
      const n = sync.writeSync(this.fd, chunk, 0, (chunk as Uint8Array).length, this.pos ?? null);
      if (this.pos !== undefined) this.pos += n;
      this.bytesWritten += n;
      cb();
    } catch (e) { cb(e as Error); }
  }
  _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    if (this.fd !== null && this.autoClose) { try { sync.closeSync(this.fd); } catch { /* closed already */ } this.fd = null; }
    cb(err);
  }
  close(cb?: (e?: Error | null) => void): void {
    if (cb) { if (this.closed) { loop.nextTick(cb as (...a: unknown[]) => void, []); return; } this.once("close", () => cb(null)); }
    if (!this.writableEnded) this.end(); else this.destroy();
  }
  destroySoon(): void { this.end(); }
}

// ---- watching ----

/** fs.watch, over FileSwitch's watchers (inotify's): 'rename' for names coming and going, 'change' for contents. */
export class FSWatcher extends EventEmitter {
  #desc: FsDescriptor | null;
  #watch: Watch | null = null;
  constructor(path: string, opts: { persistent?: boolean; encoding?: string; recursive?: boolean }) {
    super();
    let fileswitch: FsFileswitch;
    try { fileswitch = sys().client.lookup<FsFileswitch>("ossys:fs/fileswitch@0.3"); } catch { throw sysError("ENOSYS", "watch", path); }
    const desc = fileswitch.watcher();
    const kinds = FsChangeKinds.modify | FsChangeKinds.attrib | FsChangeKinds.create | FsChangeKinds.delete | FsChangeKinds.movedFrom | FsChangeKinds.movedTo | FsChangeKinds.deleteSelf | FsChangeKinds.moveSelf;
    const r = desc.addWatch(absolute(path), kinds, 0);
    if (!r.ok) { desc.drop(); throw sysError(r.error, "watch", path); }
    this.#desc = desc;
    const st = root().statAt(walk(path));
    const self = st.ok && st.value.kind !== "directory" ? path.split("/").pop()! : null;
    this.#watch = {
      desc, want: FsReadiness.readable, refed: opts.persistent !== false,
      ready: () => {
        const changes = desc.takeChanges(64 * 1024, false);
        if (!changes.ok) return;
        for (const c of changes.value) {
          if (c.kinds & FsChangeKinds.ignored) continue;
          const rename = (c.kinds & (FsChangeKinds.create | FsChangeKinds.delete | FsChangeKinds.movedFrom | FsChangeKinds.movedTo | FsChangeKinds.deleteSelf | FsChangeKinds.moveSelf)) !== 0;
          const name = c.name || self;
          this.emit("change", rename ? "rename" : "change", opts.encoding === "buffer" && name ? Buffer.from(name) : name);
        }
      },
    };
    loop.watch(this.#watch);
  }
  close(): void {
    if (!this.#desc) return;
    if (this.#watch) loop.unwatch(this.#watch);
    this.#desc.drop();
    this.#desc = null;
    loop.nextTick(() => this.emit("close"), []);
  }
  ref(): this { if (this.#watch) loop.setRef(this.#watch, true); return this; }
  unref(): this { if (this.#watch) loop.setRef(this.#watch, false); return this; }
}
const statWatchers = new Map<string, { timer: { unref(): void; close(): void }; listeners: Set<(c: Stats, p: Stats) => void>; last: Stats }>();
const emptyStats = () => new Stats({ kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0, ino: 0n, dev: 0n, nlink: 0 });

export function makeFs(timers: { setInterval(fn: () => void, ms: number): { unref(): void; close(): void } }): Record<string, unknown> {
  const fs: Record<string, unknown> = { ...sync, constants, Stats, BigIntStats, Dirent, Dir, StatFs, ReadStream, WriteStream, FSWatcher, F_OK, R_OK, W_OK, X_OK };
  const results: Record<string, (r: unknown, args: unknown[]) => unknown[]> = {
    readSync: (r, a) => [r, a[1]], writeSync: (r, a) => [r, a[1]], readvSync: (r, a) => [r, a[1]], writevSync: (r, a) => [r, a[1]],
  };
  for (const [name, fn] of Object.entries(sync)) {
    if (!name.endsWith("Sync") || typeof fn !== "function") continue;
    const base = name.slice(0, -4);
    if (base === "exists") continue;
    fs[base] = callbackOf(base, fn as (...a: unknown[]) => unknown, results[name]);
  }
  // fs.read of a pipe, socket or terminal with nothing to read yet waits in the loop, not in the call: the program's
  // timers, its other descriptors and what it writes go on meanwhile (as libuv's thread pool leaves them; esbuild-wasm's
  // service reads its requests so). A file is read at once, as before.
  const readNow = fs.read as (...a: unknown[]) => void;
  fs.read = function read(...args: unknown[]) {
    const f = typeof args[0] === "number" ? (files.get(args[0]) ?? (args[0] <= 2 ? { desc: sys().stdio[args[0]] } : undefined)) : undefined;
    const st = f?.desc ? f.desc.stat() : null;
    if (!st?.ok || st.value.kind === "regular" || st.value.kind === "directory" || typeof args[args.length - 1] !== "function") { readNow(...args); return; }
    const w: Watch = { desc: f!.desc!, want: FsReadiness.readable, refed: true, ready: () => { loop.unwatch(w); readNow(...args); } };
    loop.watch(w);
  };
  fs.realpath = Object.assign(fs.realpath as object, { native: fs.realpath });
  fs.exists = (p: unknown, cb: (v: boolean) => void) => { const v = sync.existsSync(p); loop.defer(() => cb(v)); };
  // (Optional arguments before the callback, as Node allows: fs.readFile(path, cb), fs.mkdir(path, cb).)
  fs.glob = (pattern: string | string[], o: unknown, cb?: Cb) => { if (typeof o === "function") { cb = o as Cb; o = {}; } let r: unknown, e: Error | null = null; try { r = sync.globSync(pattern, o as object); } catch (x) { e = x as Error; } loop.defer(() => cb!(e, r)); };
  fs.createReadStream = (p: PathLike, o?: string | StreamOptions) => new ReadStream(p, o);
  fs.createWriteStream = (p: PathLike, o?: string | StreamOptions) => new WriteStream(p, o);
  fs.watch = (p: PathLike, o?: string | { persistent?: boolean; encoding?: string; recursive?: boolean } | ((e: string, f: string) => void), listener?: (e: string, f: string) => void) => {
    if (typeof o === "function") { listener = o; o = {}; }
    const opts = typeof o === "string" ? { encoding: o } : o ?? {};
    const w = new FSWatcher(toPath(p), opts);
    if (listener) w.on("change", listener);
    return w;
  };
  fs.watchFile = (p: PathLike, o: { interval?: number; persistent?: boolean } | ((c: Stats, p: Stats) => void), listener?: (c: Stats, p: Stats) => void) => {
    if (typeof o === "function") { listener = o; o = {}; }
    const path = absolute(toPath(p));
    let w = statWatchers.get(path);
    if (!w) {
      const stat = () => (sync.statSync(path, { throwIfNoEntry: false }) as Stats | undefined) ?? emptyStats();
      const entry = { listeners: new Set<(c: Stats, p: Stats) => void>(), last: stat(), timer: null as unknown as { unref(): void; close(): void } };
      entry.timer = timers.setInterval(() => {
        const now = stat();
        if (now.mtimeMs !== entry.last.mtimeMs || now.size !== entry.last.size || now.ino !== entry.last.ino || now.mode !== entry.last.mode) {
          const prev = entry.last;
          entry.last = now;
          for (const l of entry.listeners) l(now, prev);
        }
      }, o.interval ?? 5007);
      if (o.persistent === false) entry.timer.unref();
      statWatchers.set(path, entry);
      w = entry;
    }
    if (listener) w.listeners.add(listener);
    return new EventEmitter();
  };
  fs.unwatchFile = (p: PathLike, listener?: (c: Stats, p: Stats) => void) => {
    const path = absolute(toPath(p));
    const w = statWatchers.get(path);
    if (!w) return;
    if (listener) w.listeners.delete(listener); else w.listeners.clear();
    if (w.listeners.size === 0) { w.timer.close(); statWatchers.delete(path); }
  };
  fs.openAsBlob = async (p: PathLike) => new Blob([sync.readFileSync(p) as Buffer]);
  fs.promises = makePromises(fs);
  return fs;
}

/** The promise of what `fn` gives, done now and settled at the loop's next turn (as Node's thread pool would settle it). */
function later<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    let r: T | undefined, e: unknown = null, failed = false;
    try { r = fn(); } catch (x) { e = x; failed = true; }
    loop.defer(() => (failed ? reject(e) : resolve(r as T)));
  });
}

function makePromises(fs: Record<string, unknown>): Record<string, unknown> {
  const p: Record<string, unknown> = { constants };
  for (const [name, fn] of Object.entries(sync)) {
    if (!name.endsWith("Sync") || typeof fn !== "function") continue;
    const base = name.slice(0, -4);
    if (["exists", "close", "read", "write", "readv", "writev", "fstat", "ftruncate", "fsync", "fdatasync", "fchmod", "fchown", "futimes", "opendir"].includes(base)) continue;
    // Done now, settled at the loop's next turn: as Node's thread pool would, so what is ordered around it is as in Node.
    p[base] = (...args: unknown[]) => later(() => (fn as (...a: unknown[]) => unknown)(...args));
  }
  p.open = (path: PathLike, flags?: string | number, mode?: number) => later(() => new FileHandle(sync.openSync(path, flags ?? "r", mode)));
  p.opendir = (path: PathLike, o?: { recursive?: boolean }) => later(() => sync.opendirSync(path, o));
  p.readFile = async (path: PathLike | FileHandle, o?: string | { encoding?: string | null; flag?: string; signal?: AbortSignal }) => {
    if ((o as { signal?: AbortSignal } | undefined)?.signal?.aborted) throw Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
    return later(() => sync.readFileSync(path instanceof FileHandle ? path.fd : path, o as string));
  };
  p.writeFile = async (path: PathLike | FileHandle, data: unknown, o?: string | { encoding?: string; mode?: number; flag?: string }) => {
    if (data && typeof data === "object" && !ArrayBuffer.isView(data) && (Symbol.asyncIterator in data || Symbol.iterator in data)) {
      const parts: Uint8Array[] = [];
      for await (const c of data as AsyncIterable<unknown>) parts.push(toBytes(c, encodingOf(o)));
      data = Buffer.concat(parts);
    }
    return later(() => sync.writeFileSync(path instanceof FileHandle ? path.fd : path, data, o));
  };
  p.appendFile = (path: PathLike | FileHandle, data: unknown, o?: string | { encoding?: string }) => later(() => sync.appendFileSync(path instanceof FileHandle ? path.fd : path, data, o));
  p.watch = async function* (path: PathLike, o: { signal?: AbortSignal; encoding?: string; persistent?: boolean } = {}) {
    const w = (fs.watch as (p: PathLike, o: unknown) => FSWatcher)(path, o);
    const queue: { eventType: string; filename: string }[] = [];
    let wake: (() => void) | null = null;
    w.on("change", (eventType: string, filename: string) => { queue.push({ eventType, filename }); wake?.(); });
    o.signal?.addEventListener("abort", () => { w.close(); wake?.(); });
    try {
      while (!o.signal?.aborted) {
        if (queue.length === 0) await new Promise<void>((r) => { wake = r; });
        wake = null;
        while (queue.length) yield queue.shift()!;
      }
    } finally { w.close(); }
  };
  p.glob = async function* (pattern: string | string[], o?: { cwd?: string }) { yield* sync.globSync(pattern, o); };
  p.FileHandle = FileHandle;
  return p;
}
