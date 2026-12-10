// The `ossys` command's cache on disk: the image's blobs, as HTTPFS keeps them in
// the browser's private file system, kept in a directory of the user's, so that a second run does not unpack and hash
// again what it read the first time (Python's 19 MB program, its standard library).
//
// HTTPFS asks `navigator.storage.getDirectory()` for its store (openBlobCache in packages/abi/src/image.ts), and Node
// has none, so it kept blobs in memory for the run. This gives Node's `navigator.storage` the little of the browser's
// interface that store uses, over node:fs, in the command's own process (the kernel's thread, where HTTPFS runs).
// Only blobs are kept, by the hash of their contents, so images built at different times and in different places
// share one directory safely; the image's manifest is never kept (an image that is missing must say so, not boot from
// another's list). A write goes to a temporary name and is renamed, so an entry is whole or absent; HTTPFS takes a
// kept blob only at the size its manifest gives, and hashes again one under 1 MiB, so an entry that is wrong is
// fetched afresh. The directory is held to LIMIT bytes, the entries used longest ago going first.
//
// Compiled WebAssembly is not kept: Node gives no way to keep V8's compiled code (`v8.serialize` of a
// WebAssembly.Module writes two bytes and nothing of the code), and compiling is the smaller part of a cold start
// (measured, 2 Dec 2026).
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { readFile, rename, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** At most this much is kept. */
export const LIMIT = 2 << 30;

/** `$XDG_CACHE_HOME/ossys`, else `~/.cache/ossys`. */
export function cacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg && xdg.startsWith("/") ? xdg : join(homedir(), ".cache"), "ossys");
}

const BLOB = /^[0-9a-f]{64}$/;

/** Blobs being written. */
const writing = new Set<Promise<void>>();

/** Waits (at most `ms`) for blobs being written to be on the disk: before the command exits. */
export async function written(ms = 5000): Promise<void> {
  if (writing.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(writing), new Promise((done) => { timer = setTimeout(done, ms); })]);
  clearTimeout(timer);
}

/** A directory standing for one of the private file system's: files by name, read whole, written whole. */
function directory(path: string, pruning: () => void) {
  const missing = () => new DOMException("not found", "NotFoundError");
  return {
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!BLOB.test(name)) {
        // (The manifest, and anything else not named by its contents, is neither kept nor found.)
        if (!options?.create) throw missing();
        return { async createWritable() { return { async write() {}, async close() {} }; } };
      }
      const file = join(path, name);
      if (!options?.create) {
        let data: Buffer;
        try { data = await readFile(file); } catch { throw missing(); }
        const now = new Date();
        void utimes(file, now, now).catch(() => {});
        const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data.buffer : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        return { async getFile() { return { async arrayBuffer() { return whole; } }; } };
      }
      const chunks: Uint8Array[] = [];
      return {
        async createWritable() {
          return {
            async write(data: Uint8Array) { chunks.push(new Uint8Array(data)); },
            close() {
              const temporary = `${file}.${process.pid}.part`;
              const done = (async () => {
                try {
                  await writeFile(temporary, chunks);
                  await rename(temporary, file);
                } catch {
                  try { unlinkSync(temporary); } catch { /* never written */ }
                }
              })();
              writing.add(done);
              void done.finally(() => writing.delete(done));
              pruning();
              return done;
            },
          };
        },
      };
    },
  };
}

/** Removes the entries used longest ago while the directory holds more than LIMIT, and writes left half done. */
function prune(path: string): void {
  try {
    const entries = readdirSync(path).map((name) => {
      try {
        const st = statSync(join(path, name));
        if (name.endsWith(".part")) { if (Date.now() - st.mtimeMs > 600_000) unlinkSync(join(path, name)); return null; }
        return { name, size: st.size, used: st.mtimeMs };
      } catch { return null; }
    }).filter((e) => e !== null);
    let total = entries.reduce((n, e) => n + e.size, 0);
    entries.sort((a, b) => a.used - b.used);
    for (const e of entries) {
      if (total <= LIMIT) break;
      try { unlinkSync(join(path, e.name)); total -= e.size; } catch { /* gone already */ }
    }
  } catch { /* nothing kept */ }
}

/**
 * Gives this process's `navigator.storage` a private file system kept in `dir` (cacheDir()), for HTTPFS. Returns false,
 * changing nothing, if the directory cannot be made.
 */
export function keepImage(dir = cacheDir()): boolean {
  const root = join(dir, "image");
  try { mkdirSync(root, { recursive: true }); } catch { return false; }
  let pruned = false;
  // Once a run, after the first blob kept, when the process is otherwise idle.
  const pruning = () => { if (!pruned) { pruned = true; setTimeout(() => prune(root), 2000).unref(); } };
  const blobs = directory(root, pruning);
  const storage = { async getDirectory() { return { async getDirectoryHandle(name: string) { if (name !== "ossys-image") throw new DOMException("not found", "NotFoundError"); return blobs; } }; } };
  const nav = (globalThis as { navigator?: object }).navigator;
  if (nav) Object.defineProperty(nav, "storage", { value: storage, configurable: true });
  else Object.defineProperty(globalThis, "navigator", { value: { storage }, configurable: true });
  return true;
}
