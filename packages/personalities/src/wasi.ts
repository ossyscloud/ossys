// The WASI personality: wasi_snapshot_preview1, translated into calls on descriptor handles.
// It runs inside the process worker and uses the blocking form of every call.
import { FsOpenFlags, cpuTime, type FsDescriptor, type FsErrno, type FsFileType, type FsStat } from "@ossys/abi/process";

/** Thrown by proc_exit to unwind out of the program. */
export class WasiExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

export interface WasiOptions {
  args: string[];
  env: [string, string][];
  /** stdin, stdout, stderr. */
  stdio: FsDescriptor[];
  preopens: { name: string; dir: FsDescriptor }[];
}

const E = { success: 0, acces: 2, again: 6, badf: 8, busy: 10, exist: 20, intr: 27, inval: 28, io: 29, isdir: 31, noent: 44, nospc: 51, nosys: 52, notdir: 54, notempty: 55, notsup: 58, notty: 59, perm: 63, pipe: 64, rofs: 69, spipe: 70, xdev: 75 } as const;
const ERRNO: Record<FsErrno, number> = {
  access: E.acces, again: E.again, badf: E.badf, busy: E.busy, exist: E.exist, intr: E.intr, inval: E.inval, io: E.io, isdir: E.isdir, noent: E.noent,
  nospc: E.nospc, nosys: E.nosys, notdir: E.notdir, notempty: E.notempty, notsup: E.notsup, notty: E.notty, perm: E.perm, pipe: E.pipe, rofs: E.rofs, spipe: E.spipe, xdev: E.xdev, nxio: 60, loop: 32, link: 32,
};
const FILETYPE: Record<FsFileType, number> = { unknown: 0, "character-device": 2, directory: 3, regular: 4, symlink: 7, fifo: 0, socket: 6 };

const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_SEEK = 1n << 2n;
const RIGHT_FD_TELL = 1n << 5n;
const RIGHT_FD_WRITE = 1n << 6n;
const RIGHTS_ALL = (1n << 30n) - 1n;
const OFLAG = { creat: 1, directory: 2, excl: 4, trunc: 8 };
const FDFLAG_APPEND = 1;
/** Stays well inside the call ring. */
const CHUNK = 1 << 16;

interface Fd { desc: FsDescriptor; preopen?: string; kind?: number }

const utf8 = new TextEncoder();
const text = new TextDecoder();

export class Wasi {
  readonly #fds = new Map<number, Fd>();
  readonly #args: Uint8Array[];
  readonly #env: Uint8Array[];
  #memory!: WebAssembly.Memory;

  constructor(options: WasiOptions) {
    const cstr = (s: string) => utf8.encode(`${s}\0`);
    this.#args = options.args.map(cstr);
    this.#env = options.env.map(([k, v]) => cstr(`${k}=${v}`));
    options.stdio.forEach((desc, i) => this.#fds.set(i, { desc }));
    options.preopens.forEach((p, i) => this.#fds.set(3 + i, { desc: p.dir, preopen: p.name, kind: FILETYPE.directory }));
  }

  /** Runs a WASI command to completion and returns its exit code. */
  run(instance: WebAssembly.Instance): number {
    this.#memory = instance.exports.memory as WebAssembly.Memory;
    try {
      (instance.exports._start as () => void)();
      return 0;
    } catch (e) {
      if (e instanceof WasiExit) return e.code;
      throw e;
    }
  }

  /** An import object satisfying everything `module` asks of WASI; calls we lack return ENOSYS. */
  imports(module: WebAssembly.Module): WebAssembly.Imports {
    const impl = this.#impl() as Record<string, (...a: never[]) => number>;
    const wasi: Record<string, unknown> = {};
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.module === "wasi_snapshot_preview1" && imp.kind === "function") wasi[imp.name] = impl[imp.name] ?? (() => E.nosys);
    }
    return { wasi_snapshot_preview1: wasi as WebAssembly.ModuleImports };
  }

  #view(): DataView { return new DataView(this.#memory.buffer); }
  #bytes(ptr: number, len: number): Uint8Array { return new Uint8Array(this.#memory.buffer, ptr, len); }
  #string(ptr: number, len: number): string { return text.decode(this.#bytes(ptr, len).slice()); }

  #next(): number {
    let fd = 3;
    while (this.#fds.has(fd)) fd++;
    return fd;
  }

  #kind(f: Fd): number {
    if (f.kind === undefined) {
      const s = f.desc.stat();
      f.kind = s.ok ? FILETYPE[s.value.kind] : 0;
    }
    return f.kind;
  }

  #writeStat(ptr: number, s: FsStat): void {
    const v = this.#view();
    v.setBigUint64(ptr, 0n, true);
    v.setBigUint64(ptr + 8, s.ino, true);
    v.setUint8(ptr + 16, FILETYPE[s.kind]);
    v.setBigUint64(ptr + 24, 1n, true);
    v.setBigUint64(ptr + 32, s.size, true);
    v.setBigUint64(ptr + 40, s.atimeNs ?? s.mtimeNs, true);
    v.setBigUint64(ptr + 48, s.mtimeNs, true);
    v.setBigUint64(ptr + 56, s.ctimeNs ?? s.mtimeNs, true);
  }

  #sizes(list: Uint8Array[], countPtr: number, sizePtr: number): number {
    const v = this.#view();
    v.setUint32(countPtr, list.length, true);
    v.setUint32(sizePtr, list.reduce((n, b) => n + b.length, 0), true);
    return E.success;
  }
  #strings(list: Uint8Array[], ptrs: number, buf: number): number {
    for (const b of list) {
      this.#view().setUint32(ptrs, buf, true);
      this.#bytes(buf, b.length).set(b);
      ptrs += 4;
      buf += b.length;
    }
    return E.success;
  }

  #impl() {
    const fd = (n: number): Fd | undefined => this.#fds.get(n);
    return {
      args_sizes_get: (count: number, size: number) => this.#sizes(this.#args, count, size),
      args_get: (ptrs: number, buf: number) => this.#strings(this.#args, ptrs, buf),
      environ_sizes_get: (count: number, size: number) => this.#sizes(this.#env, count, size),
      environ_get: (ptrs: number, buf: number) => this.#strings(this.#env, ptrs, buf),

      clock_res_get: (_id: number, ptr: number) => { this.#view().setBigUint64(ptr, 1_000_000n, true); return E.success; },
      clock_time_get: (id: number, _precision: bigint, ptr: number) => {
        // 2 and 3 are the processor time of the process and of its (one) thread.
        const ns = id === 0 ? BigInt(Date.now()) * 1_000_000n : id === 2 || id === 3 ? BigInt(cpuTime()) * 1000n : BigInt(Math.round(performance.now() * 1e6));
        this.#view().setBigUint64(ptr, ns, true);
        return E.success;
      },
      random_get: (ptr: number, len: number) => {
        for (let at = 0; at < len; at += CHUNK) {
          const chunk = new Uint8Array(Math.min(CHUNK, len - at));
          crypto.getRandomValues(chunk);
          this.#bytes(ptr + at, chunk.length).set(chunk);
        }
        return E.success;
      },
      sched_yield: () => E.success,
      proc_exit: (code: number) => { throw new WasiExit(code); },

      fd_close: (n: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        this.#fds.delete(n);
        // (One handle may be several of them: a program started with `2>&1`. It goes with the last.)
        const handleOf = (d: FsDescriptor) => (d as unknown as { handle: number }).handle;
        if (![...this.#fds.values()].some((o) => handleOf(o.desc) === handleOf(f.desc))) f.desc.drop();
        return E.success;
      },
      fd_fdstat_get: (n: number, ptr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const kind = this.#kind(f);
        const rights = kind === FILETYPE["character-device"] ? RIGHTS_ALL & ~(RIGHT_FD_SEEK | RIGHT_FD_TELL) : RIGHTS_ALL;
        const v = this.#view();
        v.setUint8(ptr, kind);
        v.setUint16(ptr + 2, 0, true);
        v.setBigUint64(ptr + 8, rights, true);
        v.setBigUint64(ptr + 16, rights, true);
        return E.success;
      },
      fd_fdstat_set_flags: (n: number) => (fd(n) ? E.success : E.badf),
      fd_filestat_get: (n: number, ptr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const s = f.desc.stat();
        if (!s.ok) return ERRNO[s.error];
        this.#writeStat(ptr, s.value);
        return E.success;
      },
      fd_prestat_get: (n: number, ptr: number) => {
        const f = fd(n);
        if (f?.preopen === undefined) return E.badf;
        const v = this.#view();
        v.setUint8(ptr, 0);
        v.setUint32(ptr + 4, utf8.encode(f.preopen).length, true);
        return E.success;
      },
      fd_prestat_dir_name: (n: number, ptr: number, len: number) => {
        const f = fd(n);
        if (f?.preopen === undefined) return E.badf;
        const name = utf8.encode(f.preopen);
        if (name.length > len) return E.inval;
        this.#bytes(ptr, name.length).set(name);
        return E.success;
      },
      fd_read: (n: number, iovs: number, count: number, nreadPtr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        let total = 0;
        // A short read means "that is all for now": return it rather than wait for more.
        let short = false;
        for (let i = 0; i < count && !short; i++) {
          const ptr = this.#view().getUint32(iovs + i * 8, true);
          const len = this.#view().getUint32(iovs + i * 8 + 4, true);
          let got = 0;
          while (got < len && !short) {
            const want = Math.min(CHUNK, len - got);
            const r = f.desc.read(want);
            if (!r.ok) {
              if (total + got === 0) return ERRNO[r.error];
              short = true;
              break;
            }
            this.#bytes(ptr + got, r.value.length).set(r.value);
            got += r.value.length;
            short = r.value.length < want;
          }
          total += got;
        }
        this.#view().setUint32(nreadPtr, total, true);
        return E.success;
      },
      fd_write: (n: number, iovs: number, count: number, nwrittenPtr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        let total = 0;
        for (let i = 0; i < count; i++) {
          const ptr = this.#view().getUint32(iovs + i * 8, true);
          const len = this.#view().getUint32(iovs + i * 8 + 4, true);
          for (let at = 0; at < len; ) {
            const r = f.desc.write(this.#bytes(ptr + at, Math.min(CHUNK, len - at)).slice());
            if (!r.ok) {
              if (total > 0) { this.#view().setUint32(nwrittenPtr, total, true); return E.success; }
              return ERRNO[r.error];
            }
            at += r.value;
            total += r.value;
            if (r.value === 0) { i = count; break; }
          }
        }
        this.#view().setUint32(nwrittenPtr, total, true);
        return E.success;
      },
      fd_seek: (n: number, offset: bigint, whence: number, ptr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const w = (["set", "cur", "end"] as const)[whence];
        if (!w) return E.inval;
        const r = f.desc.seek(offset, w);
        if (!r.ok) return ERRNO[r.error];
        this.#view().setBigUint64(ptr, r.value, true);
        return E.success;
      },
      fd_tell: (n: number, ptr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.seek(0n, "cur");
        if (!r.ok) return ERRNO[r.error];
        this.#view().setBigUint64(ptr, r.value, true);
        return E.success;
      },
      fd_readdir: (n: number, buf: number, bufLen: number, cookie: bigint, usedPtr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.readDir();
        if (!r.ok) return ERRNO[r.error];
        let used = 0;
        for (let i = Number(cookie); i < r.value.length && used < bufLen; i++) {
          const entry = r.value[i]!;
          const name = utf8.encode(entry.name);
          const rec = new Uint8Array(24 + name.length);
          const v = new DataView(rec.buffer);
          v.setBigUint64(0, BigInt(i + 1), true);
          v.setBigUint64(8, entry.ino, true);
          v.setUint32(16, name.length, true);
          v.setUint8(20, FILETYPE[entry.kind]);
          rec.set(name, 24);
          // A record that does not fit is truncated, which tells the caller to come back for it.
          const take = Math.min(rec.length, bufLen - used);
          this.#bytes(buf + used, take).set(rec.subarray(0, take));
          used += take;
        }
        this.#view().setUint32(usedPtr, used, true);
        return E.success;
      },
      path_open: (
        n: number, _dirflags: number, pathPtr: number, pathLen: number, oflags: number,
        rights: bigint, _inheriting: bigint, fdflags: number, fdPtr: number,
      ) => {
        const f = fd(n);
        if (!f) return E.badf;
        let flags = 0;
        if (rights & RIGHT_FD_WRITE) flags |= FsOpenFlags.write;
        if (rights & RIGHT_FD_READ || !(flags & FsOpenFlags.write)) flags |= FsOpenFlags.read;
        if (oflags & OFLAG.creat) flags |= FsOpenFlags.create;
        if (oflags & OFLAG.directory) flags |= FsOpenFlags.directory;
        if (oflags & OFLAG.excl) flags |= FsOpenFlags.exclusive;
        if (oflags & OFLAG.trunc) flags |= FsOpenFlags.truncate;
        if (fdflags & FDFLAG_APPEND) flags |= FsOpenFlags.append;
        const r = f.desc.openAt(this.#string(pathPtr, pathLen), flags, 0o666);
        if (!r.ok) return ERRNO[r.error];
        const nfd = this.#next();
        this.#fds.set(nfd, { desc: r.value });
        this.#view().setUint32(fdPtr, nfd, true);
        return E.success;
      },
      path_filestat_get: (n: number, _flags: number, pathPtr: number, pathLen: number, ptr: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.statAt(this.#string(pathPtr, pathLen));
        if (!r.ok) return ERRNO[r.error];
        this.#writeStat(ptr, r.value);
        return E.success;
      },
      path_create_directory: (n: number, pathPtr: number, pathLen: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.createDirAt(this.#string(pathPtr, pathLen), 0o777);
        return r.ok ? E.success : ERRNO[r.error];
      },
      path_unlink_file: (n: number, pathPtr: number, pathLen: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.unlinkAt(this.#string(pathPtr, pathLen));
        return r.ok ? E.success : ERRNO[r.error];
      },
      path_rename: (n: number, oldPtr: number, oldLen: number, newFd: number, newPtr: number, newLen: number) => {
        const f = fd(n);
        if (!f || !fd(newFd)) return E.badf;
        // Both paths must be given through the same directory; libc does that for one preopen.
        if (n !== newFd) return E.xdev;
        const r = f.desc.renameAt(this.#string(oldPtr, oldLen), this.#string(newPtr, newLen));
        return r.ok ? E.success : ERRNO[r.error];
      },
      path_remove_directory: (n: number, pathPtr: number, pathLen: number) => {
        const f = fd(n);
        if (!f) return E.badf;
        const r = f.desc.removeDirAt(this.#string(pathPtr, pathLen));
        return r.ok ? E.success : ERRNO[r.error];
      },
    };
  }
}
