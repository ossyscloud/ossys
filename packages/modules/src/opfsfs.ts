// OPFSFS: files kept in the browser's origin-private file system, so they survive a reload.
// Mounted at /var/cache/models, for what is large, public and can be fetched again (ADR 0165): the browser
// may drop it when the disk is short, and Log out forgets it (forgetAccount in the page's account.ts). It is
// loaded when something first looks there, in a worker of its own, so that a slow disk holds up nothing else.
//
// Limits of the backing store, to be lifted by a metadata sidecar later:
//   - no permission bits (every file reads as 0644, every directory as 0755), no symlinks;
//   - a file that is open cannot be unlinked (the call fails with `busy`).
import { err, FsOpenFlags, ok, type FsDescriptorImpl, type FsDirEntry, type FsFsStat, type FsErrno, type FsStat, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";

const STORE = "ossys-models";
const now = () => BigInt(Date.now()) * 1_000_000n;
/** OPFSFS's device number (devfs is 3, the image 2, MemFS volumes 16 and up). */
const OPFS_DEV = 4n;
const BLOCK = 4096;

/** The browser's account of what this origin may store: its quota and what is in use. */
async function statFs(): Promise<Result<FsFsStat, FsErrno>> {
  const storage = (globalThis as { navigator?: { storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> } } }).navigator?.storage;
  const est = await storage?.estimate?.().catch(() => undefined);
  if (!est || est.quota === undefined) return err("notsup");
  const blocks = Math.floor(est.quota / BLOCK);
  const free = Math.max(0, blocks - Math.ceil((est.usage ?? 0) / BLOCK));
  return ok({ fsType: "opfsfs", label: "opfs", dev: OPFS_DEV, blockSize: BLOCK, blocks: BigInt(blocks), free: BigInt(free), available: BigInt(free), files: 0n, filesFree: 0n, nameMax: 255, readOnly: false });
}

function errno(e: unknown, fallback: FsErrno = "io"): FsErrno {
  switch ((e as { name?: string } | null)?.name) {
    case "NotFoundError": return "noent";
    case "TypeMismatchError": return fallback === "io" ? "notdir" : fallback;
    case "NoModificationAllowedError": return "busy";
    case "InvalidModificationError": return "notempty";
    case "QuotaExceededError": return "nospc";
    case "TypeError": return "inval"; // a name OPFS will not accept
    default: return fallback;
  }
}

/**
 * One open file's synchronous access handle. OPFS allows a single such handle per file, so
 * every descriptor on the same file shares it.
 */
interface Shared { access: FileSystemSyncAccessHandle; refs: number; path: string; mtime: bigint; dirty: boolean }

class OpfsFs {
  readonly open = new Map<string, Shared>();
  #flushTimer: ReturnType<typeof setTimeout> | null = null;

  async acquire(path: string, handle: FileSystemFileHandle): Promise<Shared> {
    let s = this.open.get(path);
    if (!s) {
      const mtime = BigInt((await handle.getFile()).lastModified) * 1_000_000n;
      // Another open may have got in while we waited.
      s = this.open.get(path);
      if (!s) {
        s = { access: await handle.createSyncAccessHandle(), refs: 0, path, mtime, dirty: false };
        this.open.set(path, s);
      }
    }
    s.refs++;
    return s;
  }

  release(s: Shared): void {
    if (--s.refs > 0) return;
    this.open.delete(s.path);
    try {
      s.access.flush();
      s.access.close();
    } catch { /* already closed */ }
  }

  /** Written data reaches disk shortly after, without a flush per write. */
  touched(s: Shared): void {
    s.dirty = true;
    s.mtime = now();
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      for (const f of this.open.values()) {
        if (!f.dirty) continue;
        f.dirty = false;
        try { f.access.flush(); } catch { /* closed meanwhile */ }
      }
    }, 100);
  }

  closeAll(): void {
    for (const s of this.open.values()) {
      try { s.access.flush(); s.access.close(); } catch { /* ignore */ }
    }
    this.open.clear();
  }
}

class OpfsFile implements FsDescriptorImpl {
  readonly #fs: OpfsFs;
  readonly #s: Shared;
  readonly #flags: number;
  #pos = 0;
  #closed = false;

  constructor(fs: OpfsFs, shared: Shared, flags: number) {
    this.#fs = fs;
    this.#s = shared;
    this.#flags = flags;
  }

  read(len: number): Result<Uint8Array, FsErrno> {
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    try {
      const buf = new Uint8Array(Math.max(0, Math.min(len, this.#s.access.getSize() - this.#pos)));
      const n = buf.length ? this.#s.access.read(buf, { at: this.#pos }) : 0;
      this.#pos += n;
      return ok(buf.subarray(0, n));
    } catch (e) { return err(errno(e)); }
  }

  /** As `read`, from `offset`, leaving the position alone. */
  readAt(offset: bigint, len: number): Result<Uint8Array, FsErrno> {
    if (!(this.#flags & FsOpenFlags.read)) return err("badf");
    try {
      const at = Number(offset);
      const buf = new Uint8Array(Math.max(0, Math.min(len, this.#s.access.getSize() - at)));
      const n = buf.length ? this.#s.access.read(buf, { at }) : 0;
      return ok(buf.subarray(0, n));
    } catch (e) { return err(errno(e)); }
  }

  write(data: Uint8Array): Result<number, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    try {
      if (this.#flags & FsOpenFlags.append) this.#pos = this.#s.access.getSize();
      const n = this.#s.access.write(data as Uint8Array<ArrayBuffer>, { at: this.#pos });
      this.#pos += n;
      this.#fs.touched(this.#s);
      return ok(n);
    } catch (e) { return err(errno(e)); }
  }

  /** As `write`, at `offset` (at the end of a file opened for appending, as Linux's pwrite does), leaving the position alone. */
  writeAt(offset: bigint, data: Uint8Array): Result<number, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    try {
      const at = this.#flags & FsOpenFlags.append ? this.#s.access.getSize() : Number(offset);
      const n = this.#s.access.write(data as Uint8Array<ArrayBuffer>, { at });
      this.#fs.touched(this.#s);
      return ok(n);
    } catch (e) { return err(errno(e)); }
  }

  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    try {
      const from = whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#s.access.getSize());
      const to = from + offset;
      if (to < 0n || to > BigInt(Number.MAX_SAFE_INTEGER)) return err("inval");
      this.#pos = Number(to);
      return ok(to);
    } catch (e) { return err(errno(e)); }
  }

  statFs() { return statFs(); }

  stat(): Result<FsStat, FsErrno> {
    try {
      return ok({ kind: "regular", size: BigInt(this.#s.access.getSize()), mtimeNs: this.#s.mtime, mode: 0o644, ino: 0n, dev: OPFS_DEV, nlink: 1 });
    } catch (e) { return err(errno(e)); }
  }

  setSize(size: bigint): Result<void, FsErrno> {
    if (!(this.#flags & FsOpenFlags.write)) return err("badf");
    try {
      this.#s.access.truncate(Number(size));
      this.#fs.touched(this.#s);
      return ok(undefined);
    } catch (e) { return err(errno(e)); }
  }

  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  setTimeAt() { return err("notdir" as const); }
  setModeAt() { return err("notdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }

  drop(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#fs.release(this.#s);
  }
}

class OpfsDir implements FsDescriptorImpl {
  readonly #fs: OpfsFs;
  /** Handles from the directory this descriptor was opened on, down to where it is now. */
  readonly #chain: FileSystemDirectoryHandle[];
  readonly #path: string[];

  constructor(fs: OpfsFs, chain: FileSystemDirectoryHandle[], path: string[]) {
    this.#fs = fs;
    this.#chain = chain;
    this.#path = path;
  }

  /** Walks to the directory holding the last component of `path`. */
  async #walk(path: string): Promise<Result<{ chain: FileSystemDirectoryHandle[]; path: string[]; name: string }, FsErrno>> {
    if (path.startsWith("/")) return err("perm");
    const chain = [this.#chain[this.#chain.length - 1]!];
    const at = [...this.#path];
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    for (const [i, part] of parts.entries()) {
      if (part === "..") {
        if (chain.length === 1) return err("perm");
        chain.pop();
        at.pop();
        continue;
      }
      if (i === parts.length - 1) return ok({ chain, path: at, name: part });
      try {
        chain.push(await chain[chain.length - 1]!.getDirectoryHandle(part));
        at.push(part);
      } catch (e) { return err(errno(e)); }
    }
    return ok({ chain, path: at, name: "" });
  }

  async #kind(dir: FileSystemDirectoryHandle, name: string): Promise<"directory" | "regular" | null> {
    try { await dir.getDirectoryHandle(name); return "directory"; } catch (e) { if (errno(e) !== "notdir" && errno(e) !== "noent") throw e; }
    try { await dir.getFileHandle(name); return "regular"; } catch { return null; }
  }

  async openAt(path: string, flags: number): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const w = await this.#walk(path);
    if (!w.ok) return w;
    const { chain, path: at, name } = w.value;
    const dir = chain[chain.length - 1]!;
    try {
      const kind = name === "" ? "directory" : await this.#kind(dir, name);
      if (kind === "directory") {
        if (flags & FsOpenFlags.create && flags & FsOpenFlags.exclusive) return err("exist");
        if (flags & (FsOpenFlags.write | FsOpenFlags.truncate)) return err("isdir");
        return ok(name === "" ? new OpfsDir(this.#fs, chain, at) : new OpfsDir(this.#fs, [...chain, await dir.getDirectoryHandle(name)], [...at, name]));
      }
      if (flags & FsOpenFlags.directory) return err(kind ? "notdir" : "noent");
      if (!kind && !(flags & FsOpenFlags.create)) return err("noent");
      if (kind && flags & FsOpenFlags.create && flags & FsOpenFlags.exclusive) return err("exist");
      const shared = await this.#fs.acquire([...at, name].join("/"), await dir.getFileHandle(name, { create: !kind }));
      if (flags & FsOpenFlags.truncate && flags & FsOpenFlags.write) {
        shared.access.truncate(0);
        this.#fs.touched(shared);
      }
      return ok(new OpfsFile(this.#fs, shared, flags));
    } catch (e) { return err(errno(e)); }
  }

  async statAt(path: string): Promise<Result<FsStat, FsErrno>> {
    const w = await this.#walk(path);
    if (!w.ok) return w;
    const { chain, path: at, name } = w.value;
    const dirStat: FsStat = { kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o755, ino: 0n, dev: OPFS_DEV, nlink: 1 };
    if (name === "") return ok(dirStat);
    try {
      const dir = chain[chain.length - 1]!;
      const kind = await this.#kind(dir, name);
      if (!kind) return err("noent");
      if (kind === "directory") return ok(dirStat);
      const open = this.#fs.open.get([...at, name].join("/"));
      if (open) return ok({ kind: "regular", size: BigInt(open.access.getSize()), mtimeNs: open.mtime, mode: 0o644, ino: 0n, dev: OPFS_DEV, nlink: 1 });
      const file = await (await dir.getFileHandle(name)).getFile();
      return ok({ kind: "regular", size: BigInt(file.size), mtimeNs: BigInt(file.lastModified) * 1_000_000n, mode: 0o644, ino: 0n, dev: OPFS_DEV, nlink: 1 });
    } catch (e) { return err(errno(e)); }
  }

  stat(): Promise<Result<FsStat, FsErrno>> { return this.statAt("."); }
  statFs() { return statFs(); }

  async readDir(): Promise<Result<FsDirEntry[], FsErrno>> {
    try {
      const out: FsDirEntry[] = [];
      const dir = this.#chain[this.#chain.length - 1]! as FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> };
      for await (const [name, handle] of dir.entries()) out.push({ name, kind: handle.kind === "directory" ? "directory" : "regular", ino: 0n });
      return ok(out.sort((a, b) => (a.name < b.name ? -1 : 1)));
    } catch (e) { return err(errno(e)); }
  }

  async createDirAt(path: string): Promise<Result<void, FsErrno>> {
    const w = await this.#walk(path);
    if (!w.ok) return w;
    const dir = w.value.chain[w.value.chain.length - 1]!;
    try {
      if (w.value.name === "" || (await this.#kind(dir, w.value.name))) return err("exist");
      await dir.getDirectoryHandle(w.value.name, { create: true });
      return ok(undefined);
    } catch (e) { return err(errno(e)); }
  }

  async #remove(path: string, wantDir: boolean): Promise<Result<void, FsErrno>> {
    const w = await this.#walk(path);
    if (!w.ok) return w;
    const { chain, path: at, name } = w.value;
    if (name === "") return err("inval");
    try {
      const dir = chain[chain.length - 1]!;
      const kind = await this.#kind(dir, name);
      if (!kind) return err("noent");
      if (wantDir && kind !== "directory") return err("notdir");
      if (!wantDir && kind === "directory") return err("isdir");
      if (!wantDir && this.#fs.open.has([...at, name].join("/"))) return err("busy");
      await dir.removeEntry(name);
      return ok(undefined);
    } catch (e) { return err(errno(e)); }
  }
  // OPFS keeps its own dates and has no permissions.
  setTimeAt() { return err("notsup" as const); }
  setModeAt() { return err("notsup" as const); }
  async renameAt(oldPath: string, newPath: string): Promise<Result<void, FsErrno>> {
    const from = await this.#walk(oldPath);
    if (!from.ok) return from;
    const to = await this.#walk(newPath);
    if (!to.ok) return to;
    if (from.value.name === "" || to.value.name === "") return err("inval");
    try {
      const fromDir = from.value.chain[from.value.chain.length - 1]!;
      const toDir = to.value.chain[to.value.chain.length - 1]!;
      const kind = await this.#kind(fromDir, from.value.name);
      if (!kind) return err("noent");
      // OPFS can move files but not directories.
      if (kind === "directory") return err("notsup");
      const target = await this.#kind(toDir, to.value.name);
      if (target === "directory") return err("isdir");
      const oldKey = [...from.value.path, from.value.name].join("/");
      const newKey = [...to.value.path, to.value.name].join("/");
      if (oldKey === newKey) return ok(undefined);
      if (this.#fs.open.has(oldKey) || this.#fs.open.has(newKey)) return err("busy");
      const handle = (await fromDir.getFileHandle(from.value.name)) as FileSystemFileHandle & { move?(dir: FileSystemDirectoryHandle, name: string): Promise<void> };
      if (handle.move) {
        if (target) await toDir.removeEntry(to.value.name);
        await handle.move(toDir, to.value.name);
      } else {
        const data = await (await handle.getFile()).arrayBuffer();
        const writable = await (await toDir.getFileHandle(to.value.name, { create: true })).createWritable();
        await writable.write(data);
        await writable.close();
        await fromDir.removeEntry(from.value.name);
      }
      return ok(undefined);
    } catch (e) { return err(errno(e)); }
  }
  unlinkAt(path: string) { return this.#remove(path, false); }
  removeDirAt(path: string) { return this.#remove(path, true); }

  read() { return err("isdir" as const); }
  write() { return err("isdir" as const); }
  seek() { return err("isdir" as const); }
  setSize() { return err("isdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

export default {
  manifest: {
    title: "OPFSFS", version: "0.12.0", kind: "js", entry: "modules/opfsfs", isolation: "worker",
    exports: ["ossys:fs/filesystem@0.11.0"], imports: ["ossys:fs/fileswitch@0.3"],
  },
  async init(ctx) {
    const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } } }).navigator?.storage;
    if (!storage?.getDirectory) throw new Error("this browser has no origin-private file system");
    const store = await (await storage.getDirectory()).getDirectoryHandle(STORE, { create: true });
    const fs = new OpfsFs();
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const offered = await fileswitch.registerAsync("opfsfs", new OpfsDir(fs, [store], []) as never);
    if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    return {
      exports: { "ossys:fs/filesystem@0.11.0": { root: () => ok(new OpfsDir(fs, [store], [])) } },
      async final() {
        await fileswitch.unregisterAsync("opfsfs");
        fs.closeAll();
      },
    };
  },
} satisfies ModuleDefinition;
