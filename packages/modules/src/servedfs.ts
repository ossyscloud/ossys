// ServedFS: file trees that programs serve, each mounted read-only at /tmp/served/<name> for as long as its program
// keeps the connection open. A program listens on an abstract Unix-domain socket and runs the *command
//   servefs <socket> <name> [-open [<path>]]
// ServedFS connects to the socket (for a confined personality's program, within that personality's own names, as its
// own connects are), mounts the tree, says where, and with -open asks the Filer to show it (or a directory in it) in a
// viewer, as `filer open` does, without waiting for it (`servefs -open <path>` shows a directory of a tree mounted already: a confined program
// cannot reach the Filer itself). Then it asks the program what it wants to know of the tree, one question at a time,
// until the program closes the connection, when the mount goes. The RISC OS personality serves archives so: a viewer
// that RISC OS's SparkFS asks for on an archive opens on its mount, and every program reads into it there.
//
// Each message, either way, is a 32-bit length (little-endian, as every number here) and that many bytes.
//   "S" path                          answered  status, kind (1 file, 2 directory), size u64, mtime u64 (ms since 1970, 0 unknown)
//   "L" path                          answered  status, then for each entry: kind, size u64, mtime u64, name length u16, name
//   "R" offset u64, length u32, path  answered  status, the bytes (fewer at the end)
// Paths are within the tree, "/" between names, "" its root. A status is 0, else one of STATUS's errnos.
//
// What is listed is kept for a few seconds, so that a viewer's stat of each entry asks nothing more; a file open for
// reading holds the piece it read last. Nothing here is on any other filing system's path: in its own worker, and
// idle until a program asks.
import { err, FsOpenFlags, ok, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFsStat, type FsStat, type Result } from "@ossys/abi";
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
const STATUS: FsErrno[] = ["noent", "notdir", "isdir", "io", "access", "inval"];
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

/** One program's tree: its connection, the questions waiting for answers, and what it has listed. */
class Tree {
  readonly dev: bigint;
  readonly name: string;
  readonly #end: FsDescriptor;
  #waiting: { resolve(r: Uint8Array | null): void }[] = [];
  #sending: Promise<unknown> = Promise.resolve();
  #gone = false;
  readonly #listed = new Map<string, { at: number; entries: Map<string, Node> }>();

  constructor(end: FsDescriptor, number: number, name: string) {
    this.#end = end;
    this.dev = DEV_MAJOR | BigInt(number);
    this.name = name;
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

  statOf(path: string, n: Node): FsStat {
    return { kind: n.kind, size: n.kind === "regular" ? n.size : 0n, mtimeNs: n.mtimeMs * 1_000_000n, mode: n.kind === "directory" ? 0o555 : 0o444, ino: inoOf(path), dev: this.dev, nlink: 1 };
  }

  statFs(): Result<FsFsStat, FsErrno> {
    return ok({ fsType: "served", label: this.name, dev: this.dev, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true });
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

/** Writes one message: its length, then it. */
async function send(end: FsDescriptor, body: Uint8Array): Promise<void> {
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, true);
  out.set(body, 4);
  for (let done = 0; done < out.length;) {
    const r = await end.writeAsync(out.subarray(done));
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

/** A directory in a tree. */
class ServedDir implements FsDescriptorImpl {
  readonly #tree: Tree;
  readonly #path: string;
  constructor(tree: Tree, path: string) { this.#tree = tree; this.#path = path; }

  async openAt(path: string, flags: number): Promise<Result<FsDescriptorImpl, FsErrno>> {
    const at = within(this.#path, path);
    if (at === null) return err("noent");
    const node = await this.#tree.stat(at);
    if (!node.ok) return err(node.error === "noent" && flags & FsOpenFlags.create ? "rofs" : node.error);
    if (flags & WRITING) return err(node.value.kind === "directory" ? "isdir" : "rofs");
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
  setSize = refused.setSize; createDirAt = refused.createDirAt; unlinkAt = refused.unlinkAt; removeDirAt = refused.removeDirAt;
  renameAt = refused.renameAt; setTimeAt = refused.setTimeAt; setModeAt = refused.setModeAt; waitReadable = refused.waitReadable;
  getTerminal = refused.getTerminal; setTerminal = refused.setTerminal;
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
    title: "ServedFS", version: "0.1.0", kind: "js", entry: "modules/servedfs", isolation: "worker",
    exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:net/local@0.2"],
    commands: [
      { name: "servefs", syntax: "*servefs <@socket> <name> [-open [<path>]]  or  *servefs -open <directory in /tmp/served>", help: "Mounts, read-only at /tmp/served/<name>, the tree the program listening on the abstract socket serves, for as long as it keeps the connection; with -open, shows it (or a directory in it) in a viewer. -open alone shows a directory of a tree mounted already." },
    ],
  },
  async init(ctx) {
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const local = await ctx.lookup("ossys:net/local@0.2");
    /** The trees mounted now, by their names in /tmp/served, and how many there have been. */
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

    /** A program's tree, from its connection to its end; the mount's path, or why not. */
    const serve = async (socket: string, asked: string, confined: string | undefined): Promise<{ path: string } | { why: string }> => {
      // (A confined program's names are within its personality's own: what it bound "@x" is that.)
      const key = confined ? `${confined}\0${socket}` : socket;
      const c = await local.connectAsync(key, new Uint8Array(0), 1, false);
      if (!c.ok) return { why: `cannot connect to ${socket} (${c.error})` };
      const end = c.value.end;
      let name = mountName(asked);
      for (let n = 2; trees.has(name); n++) name = `${mountName(asked)} (${n})`;
      const number = ++count, registered = `served-${number}`, path = `${ROOT}/${name}`;
      const tree = new Tree(end, number, name);
      const offered = await fileswitch.registerAsync(registered, new ServedDir(tree, "") as never);
      const mounted = offered.ok ? await fileswitch.mountAsync(path, registered, true) : offered;
      if (!mounted.ok) {
        if (offered.ok) await fileswitch.unregisterAsync(registered).catch(() => {});
        await end.dropAsync().catch(() => {});
        return { why: `cannot mount ${path} (${mounted.error})` };
      }
      trees.set(name, tree);
      ctx.log(`${path}: served by process ${c.value.peerPid}`);
      void tree.answers().then(async () => {
        trees.delete(name);
        await fileswitch.unregisterAsync(registered).catch(() => {});
      });
      return { path };
    };

    return {
      async command(_name, tail, out, confined) {
        const w = words(tail);
        // A directory of a tree mounted already, shown again.
        if (w.length === 2 && w[0] === "-open") {
          const at = within("", w[1]!.replace(/^\/+/, ""));
          if (at === null || !at.startsWith(`${ROOT.slice(1)}/`) || !trees.has(at.split("/")[2]!)) { await out.write(`servefs: ${w[1]} is not in a tree served here\n`); return 1; }
          show(`/${at}`);
          return 0;
        }
        const open = w.indexOf("-open");
        const inside = open >= 0 ? w.splice(open, 2)[1] ?? "" : null;
        if (w.length !== 2 || !w[0]!.startsWith("@") || w[0]!.length < 2) { await out.write("Syntax: *servefs <@socket> <name> [-open [<path>]]  or  *servefs -open <directory in /tmp/served>\n"); return 1; }
        const r = await serve(w[0]!, w[1]!, confined);
        if ("why" in r) { await out.write(`servefs: ${r.why}\n`); return 1; }
        await out.write(`${r.path}\n`);
        if (inside === null) return 0;
        const at = within("", inside);
        if (at === null) { await out.write(`servefs: ${inside} is not in the tree\n`); return 1; }
        show(at ? `${r.path}/${at}` : r.path);
        return 0;
      },
      async final() {
        for (const name of [...trees.keys()]) trees.delete(name);
        for (let n = 1; n <= count; n++) await fileswitch.unregisterAsync(`served-${n}`).catch(() => {});
      },
    };
  },
} satisfies ModuleDefinition;
