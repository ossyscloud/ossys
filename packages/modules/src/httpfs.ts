// HTTPFS: the read-only system image. A manifest lists every file with the hash of its
// contents; a file's blob is fetched the first time it is opened and kept in the browser's
// private file storage, so later visits need no network. The image may hold symbolic links
// (manifest format 2), which FileSwitch follows: a path through one here is `link`. A file in a
// bundle (format 4: the compiler's headers) comes with the rest of its directory's small files, in
// one request, the first time any of them is opened. A large directory's part of the list is a
// piece of its own (format 5): it is read, checked against the hash its parent list
// gives, the first time a lookup or a listing needs to look inside that directory. Every file and link is dated when
// the image was built (the manifest's `built`; 1970 for an image older than that), every directory 1970 (see statOf).
//
// Its argument is the URL of the image directory (holding manifest.json and blobs/); with no network, a production
// build's page names the manifest it was built with (`image=`), and only that one is used (ImageOptions). The
// reading and keeping of the manifest and blobs is shared with the page (packages/abi/src/image.ts).
import { err, FsOpenFlags, groupImageDev, ImageStore, ok, openBlobCache, parseGroups, SignedOutError, type BlobCache, type FsDescriptorImpl, type FsDirEntry, type FsFsStat, type FsErrno, type FsLinkFound, type FsStat, type ImageOptions, type Manifest, type ManifestFile, type ManifestPiece, type MaybePromise, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";
export type { BlobCache };

/** `dev`: a group's directory of the image and what is in it; the image's otherwise. */
interface FileNode { kind: "regular"; ino: bigint; file: ManifestFile; dev?: bigint }
/**
 * `piece`: what is in it is listed in that piece of the list (format 5), not yet read. `mode`: a group's
 * directory's own, from its piece's entry.
 */
interface DirNode { kind: "directory"; ino: bigint; entries: Map<string, Node>; piece?: string; dev?: bigint; mode?: number }
interface LinkNode { kind: "symlink"; ino: bigint; target: string; dev?: bigint }
type Node = FileNode | DirNode | LinkNode;

/** The image's device number (MemFS volumes are 16 and up, DevFS 3). */
const IMAGE_DEV = 2n;
const BLOCK = 4096;

/**
 * `mtimeNs`: the image's time, a file's and a link's. A directory's stays 0: fontconfig's caches, made when the ports were
 * built, record each font directory's time as 0 (SOURCE_DATE_EPOCH=0), and any other time makes fontconfig take them as
 * stale and read every font again at each start of a program that draws text.
 */
const statOf = (n: Node, mtimeNs: bigint): FsStat => ({
  kind: n.kind, size: n.kind === "regular" ? BigInt(n.file.size) : n.kind === "symlink" ? BigInt(new TextEncoder().encode(n.target).length) : 0n,
  mtimeNs: n.kind === "directory" ? 0n : mtimeNs, mode: n.kind === "regular" ? n.file.mode : n.kind === "symlink" ? 0o777 : n.mode ?? 0o555, ino: n.ino, dev: n.dev ?? IMAGE_DEV, nlink: 1,
});

/**
 * Walks `path` from `base` to what it names. A symbolic link before the end is `link` (FileSwitch
 * follows it); with `found`, the first link met anywhere is handed to it instead. `need`: the walk
 * must look in a directory whose piece of the list has not been read.
 */
function walk(base: DirNode, path: string, found?: (link: FsLinkFound) => void): Result<Node, FsErrno> | { need: DirNode } {
  if (path.startsWith("/")) return err("perm");
  const stack: Node[] = [base];
  let at = 0;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    at += 1;
    const here = stack[stack.length - 1]!;
    if (here.kind === "symlink") return err("link");
    if (here.kind !== "directory") return err("notdir");
    if (part === "..") {
      if (stack.length === 1) return err("perm");
      stack.pop();
      continue;
    }
    // (A directory whose piece of the list is not yet read: read it, then walk again.)
    if (here.piece !== undefined) return { need: here };
    const next = here.entries.get(part);
    if (!next) return err("noent");
    if (next.kind === "symlink" && found) { found({ at, target: next.target }); return err("link"); }
    stack.push(next);
  }
  return ok(stack[stack.length - 1]!);
}

/** `groups`: the user's groups, whose directories of the image they may read. */
export type HttpFsOptions = ImageOptions & { groups?: readonly { name: string; gid: number }[] };

export class HttpFs extends ImageStore {
  readonly #log: (message: string) => void;
  readonly #groups: ReadonlyMap<string, number>;
  #ino = 1n;
  /** Said once, until a read works again: the gate's session has ended. */
  #toldSignedOut = false;
  root!: DirNode;
  /** The bytes in all the image's files. */
  bytes = 0;
  /** How many files and directories it holds. */
  count = 0;
  /** When the image was built: the time of every file and link in it. */
  mtimeNs = 0n;

  constructor(options: HttpFsOptions) {
    super(options);
    this.#log = options.log;
    this.#groups = new Map((options.groups ?? []).map((g) => [g.name, g.gid]));
  }

  /** A read failed because the session with the server has ended (the page offers "Sign in again"). */
  signedOut(): void {
    if (this.#toldSignedOut) return;
    this.#toldSignedOut = true;
    this.#log("the session with OSSys's server has ended: sign in again (the bar at the top of the page), then try again");
  }

  readSucceeded(): void { this.#toldSignedOut = false; }

  override async load(): Promise<void> {
    await super.load();
    const manifest = this.manifest;
    this.#ino = 1n;
    this.root = { kind: "directory", ino: this.#ino++, entries: new Map() };
    this.#add(manifest);
    this.bytes = manifest.whole?.bytes ?? Object.values(manifest.files).reduce((n, f) => n + f.size, 0);
    this.count = manifest.whole?.entries ?? Object.keys(manifest.files).length + Object.keys(manifest.links ?? {}).length;
    this.mtimeNs = Number.isSafeInteger(manifest.built) && manifest.built! > 0 ? BigInt(manifest.built!) * 1_000_000_000n : 0n;
  }

  /** Places what a list holds in the tree: its files, links, and its pieces as directories not yet read. */
  #add(list: Pick<Manifest, "files" | "links" | "pieces">, dev?: bigint): void {
    const place = (path: string, node: (ino: bigint) => Node, piece?: string) => {
      const parts = path.split("/");
      let dir = this.root;
      for (const part of parts.slice(0, -1)) {
        let next = dir.entries.get(part);
        if (!next) dir.entries.set(part, (next = { kind: "directory", ino: this.#ino++, entries: new Map(), ...(dev === undefined ? {} : { dev }) }));
        if (next.kind !== "directory") throw new Error(`image manifest: ${path} is inside a file`);
        dir = next;
      }
      const name = parts[parts.length - 1]!;
      const there = dir.entries.get(name);
      // (Should a piece's directory be there already, it is that directory that waits for the piece.)
      if (piece !== undefined && there?.kind === "directory") {
        const waiting = node(there.ino) as DirNode;
        waiting.entries = there.entries;
        Object.assign(there, waiting);
      }
      else dir.entries.set(name, node(this.#ino++));
    };
    const own = dev === undefined ? {} : { dev };
    for (const [path, file] of Object.entries(list.files)) place(path, (ino) => ({ kind: "regular", ino, file, ...own }));
    for (const [path, target] of Object.entries(list.links ?? {})) place(path, (ino) => ({ kind: "symlink", ino, target, ...own }));
    for (const [dir, ref] of Object.entries(list.pieces ?? {})) {
      // A group's directory: root's, in that group, its mode as declared (read-only), and there only for
      // the group's members. To anyone else it is not in the tree at all: not listed, "no such file" when
      // named, and its piece never asked for (the gate would refuse it). A directory made only to hold
      // it is left out with it.
      const gid = ref.group === undefined ? undefined : this.#groups.get(ref.group);
      if (ref.group !== undefined && gid === undefined) continue;
      const group = gid === undefined ? own : { dev: groupImageDev(gid), mode: (ref.mode ?? 0o750) & 0o7555 };
      place(dir, (ino) => ({ kind: "directory", ino, entries: new Map(), piece: dir, ...group }), dir);
    }
  }

  /** A piece has joined the manifest: what it lists joins the tree, under its directory, which is read now. */
  protected override pieceRead(piece: ManifestPiece): void {
    let dir: Node | undefined = this.root;
    for (const part of piece.piece.split("/")) dir = dir?.kind === "directory" ? dir.entries.get(part) : undefined;
    if (dir?.kind === "directory") dir.piece = undefined;
    this.#add(piece, dir?.kind === "directory" ? dir.dev : undefined);
  }

  /** Reads the piece of the list `dir` is waiting for: ok, or why it could not be had. */
  async open(dir: DirNode): Promise<Result<true, FsErrno>> {
    if (dir.piece === undefined) return ok(true);
    try {
      await this.reach(dir.piece);
      this.readSucceeded();
      return dir.piece === undefined ? ok(true) : err("io");
    } catch (e) {
      if (e instanceof SignedOutError) { this.signedOut(); return err("access"); }
      this.#log(`image: the list of /${dir.piece} could not be read (${e instanceof Error ? e.message : String(e)})`);
      return err("io");
    }
  }
}

/** `f` of a value, or of a promise's value when it comes. */
const then = <T, U>(v: MaybePromise<T>, f: (t: T) => U): MaybePromise<U> => (v instanceof Promise ? v.then(f) : f(v as T));

class ImageDescriptor implements FsDescriptorImpl {
  readonly #fs: HttpFs;
  readonly #node: Node;
  #pos = 0;
  /** The file's contents once read (the image does not hold a large one for the open file: see ImageStore's blob). */
  #bytes: Uint8Array | undefined;

  constructor(fs: HttpFs, node: Node) {
    this.#fs = fs;
    this.#node = node;
  }

  async #data(): Promise<Result<Uint8Array, FsErrno>> {
    if (this.#node.kind === "directory") return err("isdir");
    if (this.#node.kind === "symlink") return err("inval");
    try {
      const bytes = this.#bytes ??= await this.#fs.blob(this.#node.file);
      this.#fs.readSucceeded();
      return ok(bytes);
    } catch (e) {
      // (Behind the sign-in gate, an ended session is "permission denied" and one clear message, not a failed read.)
      if (e instanceof SignedOutError) { this.#fs.signedOut(); return err("access"); }
      return err("io");
    }
  }

  async read(len: number): Promise<Result<Uint8Array, FsErrno>> {
    const data = await this.#data();
    if (!data.ok) return data;
    const out = data.value.slice(this.#pos, this.#pos + len);
    this.#pos += out.length;
    return ok(out);
  }

  /** As `read`, from `offset`, leaving the position alone. */
  async readAt(offset: bigint, len: number): Promise<Result<Uint8Array, FsErrno>> {
    const data = await this.#data();
    if (!data.ok) return data;
    const at = offset > BigInt(data.value.length) ? data.value.length : Number(offset);
    return ok(data.value.slice(at, at + len));
  }

  seek(offset: bigint, whence: "set" | "cur" | "end"): Result<bigint, FsErrno> {
    if (this.#node.kind !== "regular") return err(this.#node.kind === "directory" ? "isdir" : "inval");
    const from = whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#node.file.size);
    const to = from + offset;
    if (to < 0n || to > 0x7fffffffn) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }

  stat(): Result<FsStat, FsErrno> { return ok(statOf(this.#node, this.#fs.mtimeNs)); }

  /** The whole image is "used" and nothing is free: it cannot be written. */
  statFs(): Result<FsFsStat, FsErrno> {
    const blocks = BigInt(Math.ceil(this.#fs.bytes / BLOCK));
    const files = BigInt(this.#fs.count);
    return ok({ fsType: "httpfs", label: "image", dev: IMAGE_DEV, blockSize: BLOCK, blocks, free: 0n, available: 0n, files, filesFree: 0n, nameMax: 255, readOnly: true });
  }

  #dir(): Result<DirNode, FsErrno> { return this.#node.kind === "directory" ? ok(this.#node) : err("notdir"); }

  /** Walks from this directory; at once, unless a piece of the list must be read on the way. */
  #walk(path: string, found?: (link: FsLinkFound) => void): MaybePromise<Result<Node, FsErrno>> {
    const d = this.#dir();
    if (!d.ok) return d;
    const walked = walk(d.value, path, found);
    return "need" in walked ? this.#fs.open(walked.need).then((r) => (r.ok ? this.#walk(path, found) : r)) : walked;
  }

  readDir(): MaybePromise<Result<FsDirEntry[], FsErrno>> {
    const d = this.#dir();
    if (!d.ok) return d;
    const list = () => ok([...d.value.entries].map(([name, n]) => ({ name, kind: n.kind, ino: n.ino })));
    return d.value.piece === undefined ? list() : this.#fs.open(d.value).then((r) => (r.ok ? list() : r));
  }

  openAt(path: string, flags: number): MaybePromise<Result<ImageDescriptor, FsErrno>> {
    return then(this.#walk(path), (found) => this.#opened(found, flags));
  }

  #opened(found: Result<Node, FsErrno>, flags: number): Result<ImageDescriptor, FsErrno> {
    if (!found.ok) return found.error === "noent" && flags & FsOpenFlags.create ? err("rofs") : found;
    if (found.value.kind === "symlink") return err(flags & FsOpenFlags.nofollow ? "loop" : "link");
    if (flags & (FsOpenFlags.write | FsOpenFlags.truncate | FsOpenFlags.append)) return err(found.value.kind === "directory" ? "isdir" : "rofs");
    if (flags & FsOpenFlags.directory && found.value.kind !== "directory") return err("notdir");
    return ok(new ImageDescriptor(this.#fs, found.value));
  }

  statAt(path: string): MaybePromise<Result<FsStat, FsErrno>> {
    return then(this.#walk(path), (found) => (found.ok ? ok(statOf(found.value, this.#fs.mtimeNs)) : found));
  }

  readLinkAt(path: string): MaybePromise<Result<FsLinkFound, FsErrno>> {
    const seen: { link?: FsLinkFound } = {};
    return then(this.#walk(path, (link) => { seen.link = link; }), (found) => (seen.link ? ok(seen.link) : found.ok ? err("inval") : found));
  }

  write() { return err("rofs" as const); }
  setSize() { return err("rofs" as const); }
  createDirAt() { return err("rofs" as const); }
  unlinkAt() { return err("rofs" as const); }
  removeDirAt() { return err("rofs" as const); }
  renameAt() { return err("rofs" as const); }
  setTimeAt() { return err("rofs" as const); }
  setModeAt() { return err("rofs" as const); }
  setLinkTimeAt() { return err("rofs" as const); }
  symlinkAt() { return err("rofs" as const); }
  linkAt() { return err("rofs" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

export default {
  manifest: {
    title: "HTTPFS", version: "0.11.0", kind: "js", entry: "modules/httpfs", isolation: "kernel",
    exports: ["ossys:fs/filesystem@0.11.0"], imports: ["ossys:fs/fileswitch@0.3"],
  },
  async init(ctx, args) {
    // The image's URL, then the user's groups as `groups=<name>.<gid>+...`, and the hash of the manifest
    // the page was built with as `image=<sha-256>` (a production build's: with no network, only that one is used).
    const [base = "", ...rest] = args.trim().split(/\s+/);
    if (!base) throw new Error("HTTPFS needs the image URL as its argument");
    const groups = parseGroups(rest.find((w) => w.startsWith("groups="))?.slice(7) ?? "");
    const image = rest.find((w) => /^image=[0-9a-f]{64}$/.test(w))?.slice(6);
    const fs = new HttpFs({ base: base.endsWith("/") ? base : `${base}/`, cache: await openBlobCache(), fetch: (...a) => fetch(...a), log: ctx.log, groups, ...(image ? { image } : {}) });
    await fs.load();
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const offered = await fileswitch.registerAsync("httpfs", new ImageDescriptor(fs, fs.root) as never);
    if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    return {
      exports: { "ossys:fs/filesystem@0.11.0": { root: () => ok(new ImageDescriptor(fs, fs.root)) } },
      async final() { await fileswitch.unregisterAsync("httpfs"); },
    };
  },
} satisfies ModuleDefinition;
