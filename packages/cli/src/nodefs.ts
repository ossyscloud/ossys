// NodeFS: directories of the computer the `ossys` command runs on, as filing systems (`--mount <dir>:<path>[:ro]`).
// One module; each directory it is given is registered with FileSwitch under its own name (`node0`, `node1`...),
// which the boot mounts place. It runs in the kernel's thread, where Node's file calls are at hand, and makes them
// synchronously: a call on a host file is answered before the next is looked at, as MemFS's are.
//
// What it gives is the directory as it is: modes, sizes, dates, inodes, symbolic and hard links. It never follows a
// link itself: as every filing system does, a walk stops at one with `link` and FileSwitch follows it, so a link
// that leads out of the directory leads to that path inside OSSys, never out to the computer's files.
// (HostFS, the browser's, could not be reused: it is built on File objects and directory handles handed over by the
// page, with no modes, links or renames of directories.)
import * as fs from "node:fs";
import { join } from "node:path";
import { err, FsOpenFlags, ok, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFileType, type FsFsStat, type FsLinkFound, type FsStat, type FsWhence, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";

/** One directory of the computer, as a filing system. */
export interface NodeMount { dir: string; readOnly: boolean }

/** NodeFS's device numbers: major 7, its minor the mount's place in the list. */
const devOf = (i: number) => (7n << 32n) | BigInt(i);

const ERRNO: Record<string, FsErrno> = {
  ENOENT: "noent", EEXIST: "exist", ENOTDIR: "notdir", EISDIR: "isdir", ENOTEMPTY: "notempty", EACCES: "access",
  EPERM: "perm", EXDEV: "xdev", ENOSPC: "nospc", EDQUOT: "nospc", EINVAL: "inval", ELOOP: "loop", EBUSY: "busy",
  EROFS: "rofs", EBADF: "badf", ENAMETOOLONG: "inval", EMLINK: "perm", ENXIO: "nxio", ETXTBSY: "busy",
};
const errnoOf = (e: unknown): FsErrno => ERRNO[(e as NodeJS.ErrnoException).code ?? ""] ?? "io";
function attempt<T>(f: () => T): Result<T, FsErrno> {
  try { return ok(f()); } catch (e) { return err(errnoOf(e)); }
}

function kindOf(s: fs.BigIntStats | fs.Dirent): FsFileType {
  return s.isFile() ? "regular" : s.isDirectory() ? "directory" : s.isSymbolicLink() ? "symlink" : s.isFIFO() ? "fifo" : s.isSocket() ? "socket" : s.isCharacterDevice() ? "character-device" : "unknown";
}
const statOf = (s: fs.BigIntStats, dev: bigint): FsStat => ({
  kind: kindOf(s), size: s.size, mtimeNs: s.mtimeNs, mode: Number(s.mode & 0o7777n), ino: s.ino, dev, nlink: Number(s.nlink),
  atimeNs: s.atimeNs, btimeNs: s.birthtimeNs > 0n ? s.birthtimeNs : undefined, ctimeNs: s.ctimeNs, blocks: s.blocks,
});

class Tree {
  readonly root: string;
  readonly dev: bigint;
  readonly readOnly: boolean;
  constructor(m: NodeMount, i: number) { this.root = m.dir; this.dev = devOf(i); this.readOnly = m.readOnly; }

  host(parts: readonly string[]): string { return parts.length ? join(this.root, ...parts) : this.root; }

  /**
   * Where `path`, relative to `base`, leads: the names to it. A symbolic link before the last name is `link`, as is
   * one at the end with `end` (open, set-time, set-mode). `..` may not climb above the mounted directory (`perm`).
   */
  walk(base: readonly string[], path: string, end = false): Result<string[], FsErrno> {
    if (path.startsWith("/")) return err("perm");
    const parts = [...base];
    const names = path.split("/").filter((p) => p !== "" && p !== ".");
    for (const [i, name] of names.entries()) {
      if (name === "..") {
        if (parts.length === 0) return err("perm");
        parts.pop();
        continue;
      }
      parts.push(name);
      const last = i === names.length - 1;
      if (last && !end) break;
      let st: fs.BigIntStats | undefined;
      try { st = fs.lstatSync(this.host(parts), { bigint: true }); } catch (e) {
        if (last) break;
        return err(errnoOf(e));
      }
      if (st.isSymbolicLink()) return err("link");
      if (!last && !st.isDirectory()) return err("notdir");
    }
    return ok(parts);
  }

  writable(): Result<void, FsErrno> { return this.readOnly ? err("rofs") : ok(undefined); }

  statFs(): Result<FsFsStat, FsErrno> {
    return attempt(() => {
      const s = fs.statfsSync(this.root, { bigint: true });
      return { fsType: "nodefs", label: this.root, dev: this.dev, blockSize: Number(s.bsize), blocks: s.blocks, free: s.bfree, available: s.bavail, files: s.files, filesFree: s.ffree, nameMax: 255, readOnly: this.readOnly };
    });
  }
}

const NOT_A_TERMINAL = { getTerminal: () => err("notty" as const), setTerminal: () => err("notty" as const) };

class NodeFile implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #fd: number;
  readonly #flags: number;
  #pos = 0n;
  #closed = false;
  constructor(tree: Tree, fd: number, flags: number) { this.#tree = tree; this.#fd = fd; this.#flags = flags; }

  read(len: number): Result<Uint8Array, FsErrno> {
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    return attempt(() => {
      const buf = new Uint8Array(Math.min(len, 16 << 20));
      const n = fs.readSync(this.#fd, buf, 0, buf.length, this.#pos);
      this.#pos += BigInt(n);
      return buf.subarray(0, n);
    });
  }

  /** As `read`, from `offset`, leaving the position alone. */
  readAt(offset: bigint, len: number): Result<Uint8Array, FsErrno> {
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    return attempt(() => {
      const buf = new Uint8Array(Math.min(len, 16 << 20));
      const n = fs.readSync(this.#fd, buf, 0, buf.length, offset);
      return buf.subarray(0, n);
    });
  }

  write(data: Uint8Array): Result<number, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    return attempt(() => {
      if (this.#flags & FsOpenFlags.append) this.#pos = fs.fstatSync(this.#fd, { bigint: true }).size;
      const n = fs.writeSync(this.#fd, data, 0, data.length, Number(this.#pos));
      this.#pos += BigInt(n);
      return n;
    });
  }

  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  writeAt(offset: bigint, data: Uint8Array): Result<number, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    return attempt(() => {
      const at = this.#flags & FsOpenFlags.append ? fs.fstatSync(this.#fd, { bigint: true }).size : offset;
      return fs.writeSync(this.#fd, data, 0, data.length, Number(at));
    });
  }

  seek(offset: bigint, whence: FsWhence): Result<bigint, FsErrno> {
    const from = whence === "set" ? 0n : whence === "cur" ? this.#pos : (fs.fstatSync(this.#fd, { bigint: true }).size);
    if (from + offset < 0n) return err("inval");
    this.#pos = from + offset;
    return ok(this.#pos);
  }

  stat(): Result<FsStat, FsErrno> { return attempt(() => statOf(fs.fstatSync(this.#fd, { bigint: true }), this.#tree.dev)); }
  statFs() { return this.#tree.statFs(); }
  setSize(size: bigint): Result<void, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    return attempt(() => fs.ftruncateSync(this.#fd, Number(size)));
  }
  setTimeAt(path: string, mtimeNs: bigint): Result<void, FsErrno> {
    if (path !== "") return err("notdir");
    const w = this.#tree.writable();
    if (!w.ok) return w;
    return attempt(() => { const st = fs.fstatSync(this.#fd); fs.futimesSync(this.#fd, st.atime, Number(mtimeNs / 1000n) / 1e6); });
  }
  setModeAt(path: string, mode: number): Result<void, FsErrno> {
    if (path !== "") return err("notdir");
    const w = this.#tree.writable();
    if (!w.ok) return w;
    return attempt(() => fs.fchmodSync(this.#fd, mode & 0o7777));
  }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal = NOT_A_TERMINAL.getTerminal;
  setTerminal = NOT_A_TERMINAL.setTerminal;
  drop(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { fs.closeSync(this.#fd); } catch { /* already gone */ }
  }
}

class NodeDir implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #parts: readonly string[];
  constructor(tree: Tree, parts: readonly string[]) { this.#tree = tree; this.#parts = parts; }

  openAt(path: string, flags: number, mode: number): Result<FsDescriptorImpl, FsErrno> {
    const w = this.#tree.walk(this.#parts, path, true);
    if (!w.ok) return w;
    const where = this.#tree.host(w.value);
    let st: fs.BigIntStats | undefined;
    try { st = fs.statSync(where, { bigint: true }); } catch (e) { if (errnoOf(e) !== "noent") return err(errnoOf(e)); }
    if (st?.isDirectory()) {
      if (flags & FsOpenFlags.create && flags & FsOpenFlags.exclusive) return err("exist");
      if (flags & (FsOpenFlags.write | FsOpenFlags.truncate)) return err("isdir");
      return ok(new NodeDir(this.#tree, w.value));
    }
    if (flags & FsOpenFlags.directory) return err(st ? "notdir" : "noent");
    if (flags & (FsOpenFlags.write | FsOpenFlags.truncate | FsOpenFlags.create) && this.#tree.readOnly) return err(st || flags & FsOpenFlags.create ? "rofs" : "noent");
    const c = fs.constants;
    const access = flags & FsOpenFlags.read && flags & FsOpenFlags.write ? c.O_RDWR : flags & FsOpenFlags.write ? c.O_WRONLY : c.O_RDONLY;
    const host = access | c.O_NOFOLLOW | (flags & FsOpenFlags.create ? c.O_CREAT : 0) | (flags & FsOpenFlags.exclusive ? c.O_EXCL : 0)
      | (flags & FsOpenFlags.truncate && flags & FsOpenFlags.write ? c.O_TRUNC : 0) | (st && !st.isFile() ? c.O_NONBLOCK : 0);
    return attempt(() => new NodeFile(this.#tree, fs.openSync(where, host, mode & 0o7777), flags));
  }

  statAt(path: string): Result<FsStat, FsErrno> {
    const w = this.#tree.walk(this.#parts, path);
    if (!w.ok) return w;
    return attempt(() => statOf(fs.lstatSync(this.#tree.host(w.value), { bigint: true }), this.#tree.dev));
  }
  stat() { return this.statAt("."); }
  statFs() { return this.#tree.statFs(); }

  readDir(): Result<FsDirEntry[], FsErrno> {
    return attempt(() => {
      const here = this.#tree.host(this.#parts);
      return fs.readdirSync(here, { withFileTypes: true }).map((d) => {
        let ino = 0n;
        try { ino = fs.lstatSync(join(here, d.name), { bigint: true }).ino; } catch { /* gone meanwhile */ }
        return { name: d.name, kind: kindOf(d), ino };
      }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  /** The host path of `path` for a change: the walk, and the tree writable. */
  #changing(path: string, end = false): Result<string, FsErrno> {
    const w = this.#tree.walk(this.#parts, path, end);
    if (!w.ok) return w;
    if (w.value.length === 0) return err("inval");
    const ro = this.#tree.writable();
    return ro.ok ? ok(this.#tree.host(w.value)) : ro;
  }

  createDirAt(path: string, mode: number): Result<void, FsErrno> {
    const p = this.#changing(path);
    return p.ok ? attempt(() => fs.mkdirSync(p.value, mode & 0o7777)) : p;
  }
  unlinkAt(path: string): Result<void, FsErrno> {
    const p = this.#changing(path);
    if (!p.ok) return p;
    return attempt(() => {
      if (fs.lstatSync(p.value).isDirectory()) throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
      fs.unlinkSync(p.value);
    });
  }
  removeDirAt(path: string): Result<void, FsErrno> {
    const p = this.#changing(path);
    return p.ok ? attempt(() => fs.rmdirSync(p.value)) : p;
  }
  renameAt(oldPath: string, newPath: string): Result<void, FsErrno> {
    const from = this.#changing(oldPath);
    if (!from.ok) return from;
    const to = this.#changing(newPath);
    return to.ok ? attempt(() => fs.renameSync(from.value, to.value)) : to;
  }
  setTimeAt(path: string, mtimeNs: bigint): Result<void, FsErrno> {
    const p = path === "" ? this.#changingHere() : this.#changing(path, true);
    return p.ok ? attempt(() => fs.utimesSync(p.value, fs.statSync(p.value).atime, Number(mtimeNs / 1000n) / 1e6)) : p;
  }
  setLinkTimeAt(path: string, mtimeNs: bigint): Result<void, FsErrno> {
    const p = this.#changing(path);
    return p.ok ? attempt(() => fs.lutimesSync(p.value, fs.lstatSync(p.value).atime, Number(mtimeNs / 1000n) / 1e6)) : p;
  }
  setModeAt(path: string, mode: number): Result<void, FsErrno> {
    const p = path === "" ? this.#changingHere() : this.#changing(path, true);
    return p.ok ? attempt(() => fs.chmodSync(p.value, mode & 0o7777)) : p;
  }
  #changingHere(): Result<string, FsErrno> {
    const ro = this.#tree.writable();
    return ro.ok ? ok(this.#tree.host(this.#parts)) : ro;
  }
  readLinkAt(path: string): Result<FsLinkFound, FsErrno> {
    if (path.startsWith("/")) return err("perm");
    const parts = [...this.#parts];
    let at = 0;
    for (const name of path.split("/").filter((p) => p !== "" && p !== ".")) {
      at += 1;
      if (name === "..") {
        if (parts.length === 0) return err("perm");
        parts.pop();
        continue;
      }
      parts.push(name);
      const where = this.#tree.host(parts);
      const st = attempt(() => fs.lstatSync(where));
      if (!st.ok) return st;
      if (st.value.isSymbolicLink()) return attempt(() => ({ at, target: fs.readlinkSync(where) }));
    }
    return err("inval");
  }
  symlinkAt(target: string, path: string): Result<void, FsErrno> {
    const p = this.#changing(path);
    return p.ok ? attempt(() => fs.symlinkSync(target, p.value)) : p;
  }
  linkAt(oldPath: string, newPath: string): Result<void, FsErrno> {
    const from = this.#changing(oldPath);
    if (!from.ok) return from;
    const to = this.#changing(newPath);
    if (!to.ok) return to;
    return attempt(() => {
      if (fs.lstatSync(from.value).isDirectory()) throw Object.assign(new Error("a directory"), { code: "EPERM" });
      fs.linkSync(from.value, to.value);
    });
  }

  read() { return err("isdir" as const); }
  write() { return err("isdir" as const); }
  seek() { return err("isdir" as const); }
  setSize() { return err("isdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal = NOT_A_TERMINAL.getTerminal;
  setTerminal = NOT_A_TERMINAL.setTerminal;
}

/** The module, for the directories given: `node<i>` is the i'th, which the boot mounts name. */
export function nodeFs(mounts: readonly NodeMount[]): ModuleDefinition {
  return {
    manifest: {
      title: "NodeFS", version: "0.2.0", kind: "js", entry: "", isolation: "kernel",
      exports: ["ossys:fs/filesystem@0.10.0"], imports: ["ossys:fs/fileswitch@0.3"],
    },
    async init(ctx) {
      const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
      const trees = mounts.map((m, i) => new Tree(m, i));
      for (const [i, tree] of trees.entries()) {
        const offered = await fileswitch.registerAsync(`node${i}`, new NodeDir(tree, []) as never);
        if (!offered.ok) throw new Error(`FileSwitch refused node${i} (${offered.error})`);
      }
      return {
        exports: { "ossys:fs/filesystem@0.10.0": { root: () => (trees[0] ? ok(new NodeDir(trees[0], [])) : err("noent" as const)) } },
        async final() { for (const i of trees.keys()) await fileswitch.unregisterAsync(`node${i}`); },
      };
    },
  };
}
